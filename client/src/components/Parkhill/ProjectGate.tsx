import { useCallback, useEffect, useMemo, useRef } from 'react';
import { Ban, Briefcase } from 'lucide-react';
import { useSearchParams } from 'react-router-dom';
import { ControlCombobox } from '@librechat/client';
import { useAtom, useAtomValue, useSetAtom } from 'jotai';
import type { TConversation } from 'librechat-data-provider';
import type { OptionWithIcon } from '~/common';
import type { ParkhillProject } from './store';
import {
  isProjectsUnavailable,
  useParkhillProjectsQuery,
  useParkhillProjectFolderQuery,
  useEnsureParkhillProjectFolderMutation,
} from './queries';
import {
  NO_PROJECT,
  projectChoiceAtom,
  projectPromptAtom,
  projectRequiredAtom,
  projectScopePendingAtom,
} from './store';
import { useLocalize } from '~/hooks';

const HELP_ID = 'parkhill-project-help';
const EMPTY: ParkhillProject[] = [];

/** Updates the pane's draft conversation (the chat context's `setConversation`). */
export type DraftConversationSetter = (
  update: (current: TConversation | null) => TConversation | null,
) => void;

/** The Projects-section folder the new-chat draft is scoped to (`?projectId`). */
export type ProjectGateScope = {
  chatProjectId?: string;
  /** `true` for a folder made for an official project, `false` for a user-made one,
   *  `undefined` while unknown. */
  official?: boolean;
};

export type ProjectGateState = {
  /** Render the picker: feature on (or its state still loading) on a new chat. */
  visible: boolean;
  /** The draft can't be sent until a project or "No project" is chosen. */
  blocked: boolean;
  loading: boolean;
  unavailable: boolean;
  projects: ParkhillProject[];
  scope: ProjectGateScope;
  setConversation: DraftConversationSetter;
  retry: () => void;
};

/**
 * Parkhill fork: decides whether the new-chat composer must ask for a project.
 * Only the primary composer (`owner`) writes the shared atoms, so an added
 * multi-convo pane can't clear its choice. Fails open: an unreachable endpoint
 * (or the feature turned off) never blocks sending; a 503 from an enabled
 * server keeps the gate, with "No project" available. A new chat started from
 * a Projects-section folder that stands for an official project (`chatProjectId`)
 * starts with that project chosen. Picking an official project scopes the draft to its folder
 * (see `useProjectPick`), so the chat is listed there from its first frame; `blocked` holds while
 * that folder is being resolved.
 */
export function useProjectGate(
  owner: boolean,
  isNewConversation: boolean,
  chatProjectId: string | undefined,
  setConversation: DraftConversationSetter,
): ProjectGateState {
  const query = useParkhillProjectsQuery();
  const choice = useAtomValue(projectChoiceAtom);
  const setChoice = useSetAtom(projectChoiceAtom);
  const setPrompt = useSetAtom(projectPromptAtom);
  const setRequired = useSetAtom(projectRequiredAtom);
  const [scopePending, setScopePending] = useAtom(projectScopePendingAtom);

  const unavailable = isProjectsUnavailable(query.error);
  const loading = query.isLoading;
  const visible =
    owner && isNewConversation && (loading || unavailable || query.data?.enabled === true);

  useEffect(() => {
    if (owner) {
      setRequired(visible);
    }
  }, [owner, visible, setRequired]);

  const folder = useParkhillProjectFolderQuery(chatProjectId, visible);
  const folderNumber = chatProjectId ? folder.data?.projectNumber : undefined;
  const folderSettled = !chatProjectId || folder.isSuccess;
  const folderProject = useMemo(
    () => query.data?.projects.find((project) => project.number === folderNumber),
    [query.data?.projects, folderNumber],
  );
  /** The folder's project, so leaving that folder clears it unless the user picked since. */
  const autoChoice = useRef<ParkhillProject | null>(null);
  useEffect(() => {
    if (!visible || !folderSettled) {
      return;
    }
    if (folderProject) {
      autoChoice.current = folderProject;
      setChoice(folderProject);
      return;
    }
    const previous = autoChoice.current;
    if (previous) {
      autoChoice.current = null;
      setChoice((current) => (current === previous ? null : current));
    }
  }, [visible, folderSettled, folderProject, setChoice]);

  /** Each new chat asks again: clear the draft's choice once it stops being a new chat. */
  useEffect(() => {
    if (!owner || isNewConversation) {
      return;
    }
    autoChoice.current = null;
    setChoice(null);
    setPrompt(false);
    setScopePending(false);
  }, [owner, isNewConversation, setChoice, setPrompt, setScopePending]);

  useEffect(() => {
    if (!owner) {
      return;
    }
    return () => {
      setRequired(false);
      setChoice(null);
      setPrompt(false);
      setScopePending(false);
    };
  }, [owner, setRequired, setChoice, setPrompt, setScopePending]);

  let official: boolean | undefined;
  if (chatProjectId && folder.isSuccess) {
    official = folder.data.projectNumber != null;
  }

  return {
    visible,
    blocked: visible && (choice == null || scopePending),
    loading,
    unavailable,
    projects: query.data?.projects ?? EMPTY,
    scope: { chatProjectId, official },
    setConversation,
    retry: () => {
      query.refetch();
    },
  };
}

/**
 * Applies a picker choice. A user-made folder keeps the chat (the server never overrides one
 * either); an official folder, or none, follows the pick: the draft is scoped to the picked
 * project's folder the same way upstream's `ProjectLandingChip.applyProject` scopes it (draft
 * `chatProjectId` plus `?projectId`), so the chat is listed there from its first frame. A failed
 * lookup leaves the draft unscoped; the server still files the chat when it arrives.
 */
export function useProjectPick(
  gate: Pick<ProjectGateState, 'scope' | 'setConversation'>,
  byNumber: ReadonlyMap<string, ParkhillProject>,
): (value: string) => void {
  const setChoice = useSetAtom(projectChoiceAtom);
  const setScopePending = useSetAtom(projectScopePendingAtom);
  const [searchParams, setSearchParams] = useSearchParams();
  const ensureFolder = useEnsureParkhillProjectFolderMutation();
  /** Only the latest pick may scope the draft; an earlier, slower response is dropped. */
  const latestPick = useRef(0);
  const { scope, setConversation } = gate;

  const applyScope = useCallback(
    (chatProjectId: string | null) => {
      setConversation((current) => (current == null ? current : { ...current, chatProjectId }));
      const nextParams = new URLSearchParams(searchParams);
      if (chatProjectId) {
        nextParams.set('projectId', chatProjectId);
      } else {
        nextParams.delete('projectId');
      }
      setSearchParams(nextParams, { replace: true, flushSync: true });
    },
    [setConversation, searchParams, setSearchParams],
  );

  const pick = (value: string) => {
    const ticket = ++latestPick.current;
    if (value === NO_PROJECT) {
      setChoice('none');
      setScopePending(false);
      if (scope.chatProjectId && scope.official === true) {
        applyScope(null);
      }
      return;
    }
    const project = byNumber.get(value);
    if (!project) {
      return;
    }
    setChoice(project);
    if (scope.chatProjectId && scope.official !== true) {
      setScopePending(false);
      return;
    }
    setScopePending(true);
    ensureFolder
      .mutateAsync(project.number)
      .then(({ chatProjectId }) => {
        if (
          ticket === latestPick.current &&
          chatProjectId &&
          chatProjectId !== scope.chatProjectId
        ) {
          applyScope(chatProjectId);
        }
      })
      .catch(() => undefined)
      .finally(() => {
        if (ticket === latestPick.current) {
          setScopePending(false);
        }
      });
  };

  return pick;
}

const projectLabel = (project: ParkhillProject) => `${project.number} · ${project.name}`;

export default function ProjectGate({ gate }: { gate: ProjectGateState }) {
  const localize = useLocalize();
  const choice = useAtomValue(projectChoiceAtom);
  const [prompt, setPrompt] = useAtom(projectPromptAtom);

  const byNumber = useMemo(
    () => new Map(gate.projects.map((project) => [project.number, project])),
    [gate.projects],
  );
  const pick = useProjectPick(gate, byNumber);
  const items = useMemo<OptionWithIcon[]>(
    () => [
      {
        value: NO_PROJECT,
        label: localize('com_parkhill_no_project'),
        icon: <Ban className="text-text-secondary h-4 w-4" aria-hidden="true" />,
      },
      ...gate.projects.map((project) => ({
        value: project.number,
        label: projectLabel(project),
        icon: <Briefcase className="text-text-secondary h-4 w-4" aria-hidden="true" />,
      })),
    ],
    [gate.projects, localize],
  );

  let displayValue = localize('com_parkhill_choose_project');
  if (choice === 'none') {
    displayValue = localize('com_parkhill_no_project');
  } else if (choice != null) {
    displayValue = projectLabel(choice);
  }

  let help: { text: string; warn: boolean } | null = null;
  if (gate.unavailable) {
    help = { text: localize('com_parkhill_projects_unavailable'), warn: true };
  } else if (gate.loading) {
    help = { text: localize('com_parkhill_projects_loading'), warn: false };
  } else if (prompt && choice == null) {
    help = { text: localize('com_parkhill_project_required'), warn: true };
  }

  useEffect(() => {
    if (choice != null) {
      setPrompt(false);
    }
  }, [choice, setPrompt]);

  return (
    <div className="mt-2 flex w-full min-w-0 flex-col gap-1" data-testid="parkhill-project-gate">
      <ControlCombobox
        selectId="parkhill-project-select"
        selectedValue={choice === 'none' ? NO_PROJECT : (choice?.number ?? '')}
        displayValue={displayValue}
        items={items}
        setValue={pick}
        SelectIcon={<Briefcase className="text-text-secondary h-3.5 w-3.5" aria-hidden="true" />}
        ariaLabel={localize('com_parkhill_choose_project')}
        ariaInvalid={prompt && choice == null}
        ariaDescribedBy={help ? HELP_ID : undefined}
        searchPlaceholder={localize('com_parkhill_search_projects')}
        isCollapsed={false}
        showCarat={true}
        placement="bottom-start"
        gutter={6}
        matchTriggerWidth={true}
        unsearchedLimit={50}
        variant="field"
        containerClassName="w-full min-w-0"
        className="h-11 w-full"
      />
      {help || gate.unavailable ? (
        <div className="flex flex-wrap items-center gap-2 px-2">
          {help ? (
            <span
              id={HELP_ID}
              role="status"
              aria-live="polite"
              className={help.warn ? 'text-text-warning text-xs' : 'text-text-secondary text-xs'}
            >
              {help.text}
            </span>
          ) : null}
          {gate.unavailable ? (
            <button
              type="button"
              onClick={gate.retry}
              className="text-text-secondary hover:bg-surface-hover hover:text-text-primary focus-visible:ring-text-primary rounded-full px-2 py-1 text-xs outline-none focus-visible:ring-2"
            >
              {localize('com_ui_retry')}
            </button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
