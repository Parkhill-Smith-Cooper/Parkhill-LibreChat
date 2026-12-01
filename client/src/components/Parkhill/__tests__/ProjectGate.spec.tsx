import React from 'react';
import { createStore, Provider } from 'jotai';
import { Constants, request } from 'librechat-data-provider';
import { MemoryRouter, useSearchParams } from 'react-router-dom';
import { act, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { TConversation } from 'librechat-data-provider';
import type { DraftConversationSetter } from '../ProjectGate';
import '@testing-library/jest-dom';
import {
  projectChoiceAtom,
  projectPromptAtom,
  projectRequiredAtom,
  getParkhillProjectField,
  projectScopePendingAtom,
} from '../store';
import ProjectGate, { useProjectGate, useProjectPick } from '../ProjectGate';

jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string) => key,
}));

const PROJECTS = [
  { number: '2401.00', name: 'Main St Bridge' },
  { number: '2402.00', name: 'Harbor Park' },
];

type JotaiStore = ReturnType<typeof createStore>;

type HarnessProps = { owner?: boolean; isNew?: boolean; chatProjectId?: string };

/** The draft conversation and the gate's pick, as the composer would hold them. */
const draft: { conversation: TConversation | null; pick?: (value: string) => void } = {
  conversation: null,
};
const setDraft: DraftConversationSetter = (update) => {
  draft.conversation = update(draft.conversation);
};

function Harness({ owner = true, isNew = true, chatProjectId }: HarnessProps) {
  const gate = useProjectGate(owner, isNew, chatProjectId, setDraft);
  const byNumber = React.useMemo(
    () => new Map(gate.projects.map((project) => [project.number, project])),
    [gate.projects],
  );
  draft.pick = useProjectPick(gate, byNumber);
  const [searchParams] = useSearchParams();
  return (
    <>
      <span data-testid="blocked">{String(gate.blocked)}</span>
      <span data-testid="route-project">{searchParams.get('projectId') ?? ''}</span>
      {gate.visible ? <ProjectGate gate={gate} /> : null}
    </>
  );
}

function renderGate(store: JotaiStore, props: HarnessProps = {}) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const entry = props.chatProjectId ? `/c/new?projectId=${props.chatProjectId}` : '/c/new';
  const ui = (p: typeof props) => (
    <MemoryRouter initialEntries={[entry]}>
      <QueryClientProvider client={queryClient}>
        <Provider store={store}>
          <Harness {...p} />
        </Provider>
      </QueryClientProvider>
    </MemoryRouter>
  );
  const result = render(ui(props));
  return { ...result, rerenderWith: (p: typeof props) => result.rerender(ui(p)) };
}

const httpError = (status?: number) =>
  Object.assign(new Error('request failed'), status ? { response: { status } } : {});

describe('getParkhillProjectField', () => {
  it('does not apply to existing conversations', () => {
    const store = createStore();
    store.set(projectRequiredAtom, true);
    expect(getParkhillProjectField(store, 'abc')).toEqual({});
  });

  it('refuses a new chat without a choice while required and flags the prompt', () => {
    const store = createStore();
    store.set(projectRequiredAtom, true);
    expect(getParkhillProjectField(store, Constants.NEW_CONVO)).toBe(false);
    expect(store.get(projectPromptAtom)).toBe(true);
  });

  it('sends the project number or "none"', () => {
    const store = createStore();
    store.set(projectRequiredAtom, true);
    store.set(projectChoiceAtom, PROJECTS[0]);
    expect(getParkhillProjectField(store, null)).toEqual({ parkhillProject: '2401.00' });
    store.set(projectChoiceAtom, 'none');
    expect(getParkhillProjectField(store, Constants.NEW_CONVO)).toEqual({
      parkhillProject: 'none',
    });
  });

  it('allows sending when the feature is not required', () => {
    expect(getParkhillProjectField(createStore(), Constants.NEW_CONVO)).toEqual({});
  });
});

describe('ProjectGate', () => {
  let getSpy: jest.SpyInstance;
  let postSpy: jest.SpyInstance;

  beforeEach(() => {
    getSpy = jest.spyOn(request, 'get');
    postSpy = jest.spyOn(request, 'post');
    draft.conversation = { conversationId: Constants.NEW_CONVO } as TConversation;
  });

  afterEach(() => {
    getSpy.mockRestore();
    postSpy.mockRestore();
  });

  it('blocks a new chat while loading, then until a choice is made', async () => {
    getSpy.mockResolvedValue({ enabled: true, projects: PROJECTS });
    const store = createStore();
    renderGate(store);

    expect(screen.getByText('com_parkhill_projects_loading')).toBeInTheDocument();
    expect(store.get(projectRequiredAtom)).toBe(true);
    await waitFor(() =>
      expect(screen.queryByText('com_parkhill_projects_loading')).not.toBeInTheDocument(),
    );
    expect(screen.getByTestId('blocked')).toHaveTextContent('true');

    act(() => store.set(projectChoiceAtom, 'none'));
    expect(screen.getByTestId('blocked')).toHaveTextContent('false');
    expect(screen.getByText('com_parkhill_no_project')).toBeInTheDocument();
  });

  it('shows why a send was refused', async () => {
    getSpy.mockResolvedValue({ enabled: true, projects: PROJECTS });
    const store = createStore();
    renderGate(store);
    await waitFor(() => expect(screen.getByTestId('blocked')).toHaveTextContent('true'));

    act(() => {
      getParkhillProjectField(store, Constants.NEW_CONVO);
    });
    expect(screen.getByRole('status')).toHaveTextContent('com_parkhill_project_required');
  });

  it('renders nothing and never blocks when the feature is off', async () => {
    getSpy.mockResolvedValue({ enabled: false, projects: [] });
    const store = createStore();
    renderGate(store);
    await waitFor(() => expect(store.get(projectRequiredAtom)).toBe(false));
    expect(screen.queryByTestId('parkhill-project-gate')).not.toBeInTheDocument();
    expect(screen.getByTestId('blocked')).toHaveTextContent('false');
  });

  it('fails open when the endpoint is unreachable', async () => {
    getSpy.mockRejectedValue(httpError());
    const store = createStore();
    renderGate(store);
    await waitFor(() => expect(store.get(projectRequiredAtom)).toBe(false));
    expect(screen.queryByTestId('parkhill-project-gate')).not.toBeInTheDocument();
  });

  it('keeps the gate with "No project" and a retry when the list is unavailable', async () => {
    getSpy.mockRejectedValue(httpError(503));
    const store = createStore();
    renderGate(store);
    expect(await screen.findByText('com_parkhill_projects_unavailable')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'com_ui_retry' })).toBeInTheDocument();
    expect(store.get(projectRequiredAtom)).toBe(true);
  });

  it('does not show on an existing conversation and clears the draft choice', async () => {
    getSpy.mockResolvedValue({ enabled: true, projects: PROJECTS });
    const store = createStore();
    const { rerenderWith } = renderGate(store);
    await waitFor(() => expect(screen.getByTestId('blocked')).toHaveTextContent('true'));
    act(() => store.set(projectChoiceAtom, PROJECTS[1]));

    rerenderWith({ isNew: false });
    expect(screen.queryByTestId('parkhill-project-gate')).not.toBeInTheDocument();
    expect(store.get(projectChoiceAtom)).toBeNull();
    expect(store.get(projectRequiredAtom)).toBe(false);
  });

  it('lets a secondary composer leave the shared choice alone', async () => {
    getSpy.mockResolvedValue({ enabled: true, projects: PROJECTS });
    const store = createStore();
    store.set(projectChoiceAtom, PROJECTS[0]);
    renderGate(store, { owner: false, isNew: false });
    await waitFor(() => expect(getSpy).toHaveBeenCalled());
    expect(store.get(projectChoiceAtom)).toEqual(PROJECTS[0]);
  });

  describe('started from a project folder', () => {
    const LINKED = '64b000000000000000000001';
    const OWN = '64b000000000000000000002';

    beforeEach(() => {
      getSpy.mockImplementation((url: string) => {
        if (url === '/api/parkhill/projects') {
          return Promise.resolve({ enabled: true, projects: PROJECTS });
        }
        const projectNumber = url.endsWith(LINKED) ? '2402.00' : null;
        return Promise.resolve({ projectNumber });
      });
    });

    it("preselects the folder's official project", async () => {
      const store = createStore();
      renderGate(store, { chatProjectId: LINKED });
      await waitFor(() => expect(store.get(projectChoiceAtom)).toEqual(PROJECTS[1]));
      expect(screen.getByTestId('blocked')).toHaveTextContent('false');
      expect(getSpy).toHaveBeenCalledWith(`/api/parkhill/project-folders/${LINKED}`);
    });

    it('leaves a user-made folder unselected', async () => {
      const store = createStore();
      renderGate(store, { chatProjectId: OWN });
      await waitFor(() =>
        expect(getSpy).toHaveBeenCalledWith(`/api/parkhill/project-folders/${OWN}`),
      );
      expect(store.get(projectChoiceAtom)).toBeNull();
      expect(screen.getByTestId('blocked')).toHaveTextContent('true');
    });

    it('clears the preselection when moved to a user-made folder, but not a manual pick', async () => {
      const store = createStore();
      const { rerenderWith } = renderGate(store, { chatProjectId: LINKED });
      await waitFor(() => expect(store.get(projectChoiceAtom)).toEqual(PROJECTS[1]));

      rerenderWith({ chatProjectId: OWN });
      await waitFor(() => expect(store.get(projectChoiceAtom)).toBeNull());

      act(() => store.set(projectChoiceAtom, 'none'));
      rerenderWith({});
      expect(store.get(projectChoiceAtom)).toBe('none');
    });
  });

  describe('picking scopes the draft to the project folder', () => {
    const FOLDER = '64b0000000000000000000aa';
    const OTHER = '64b0000000000000000000bb';
    const OWN = '64b000000000000000000002';
    type Ensured = { chatProjectId: string };

    beforeEach(() => {
      getSpy.mockImplementation((url: string) => {
        if (url === '/api/parkhill/projects') {
          return Promise.resolve({ enabled: true, projects: PROJECTS });
        }
        return Promise.resolve({ projectNumber: url.endsWith(OWN) ? null : '2401.00' });
      });
    });

    const pickNow = async (value: string) => {
      await waitFor(() => expect(screen.getByTestId('parkhill-project-gate')).toBeInTheDocument());
      await waitFor(() =>
        expect(screen.queryByText('com_parkhill_projects_loading')).not.toBeInTheDocument(),
      );
      act(() => draft.pick?.(value));
    };

    it("scopes the draft and route to the project's folder, blocking until it resolves", async () => {
      let resolve: (value: Ensured) => void = () => undefined;
      postSpy.mockReturnValue(
        new Promise<Ensured>((r) => {
          resolve = r;
        }),
      );
      const store = createStore();
      renderGate(store);

      await pickNow('2401.00');
      expect(store.get(projectChoiceAtom)).toEqual(PROJECTS[0]);
      expect(screen.getByTestId('blocked')).toHaveTextContent('true');
      await waitFor(() =>
        expect(postSpy).toHaveBeenCalledWith('/api/parkhill/project-folders', {
          projectNumber: '2401.00',
        }),
      );
      expect(screen.getByTestId('blocked')).toHaveTextContent('true');

      await act(async () => resolve({ chatProjectId: FOLDER }));
      await waitFor(() => expect(screen.getByTestId('blocked')).toHaveTextContent('false'));
      expect(draft.conversation?.chatProjectId).toBe(FOLDER);
      expect(screen.getByTestId('route-project')).toHaveTextContent(FOLDER);
    });

    it('only lets the latest pick scope the draft', async () => {
      const pending: Array<(value: Ensured) => void> = [];
      postSpy.mockImplementation(
        () =>
          new Promise<Ensured>((r) => {
            pending.push(r);
          }),
      );
      const store = createStore();
      renderGate(store);

      await pickNow('2401.00');
      act(() => draft.pick?.('2402.00'));
      await waitFor(() => expect(pending).toHaveLength(2));
      await act(async () => pending[1]({ chatProjectId: OTHER }));
      await act(async () => pending[0]({ chatProjectId: FOLDER }));

      expect(draft.conversation?.chatProjectId).toBe(OTHER);
      expect(store.get(projectChoiceAtom)).toEqual(PROJECTS[1]);
      expect(store.get(projectScopePendingAtom)).toBe(false);
    });

    it('keeps a user-made folder and never creates one for it', async () => {
      const store = createStore();
      renderGate(store, { chatProjectId: OWN });
      await waitFor(() =>
        expect(getSpy).toHaveBeenCalledWith(`/api/parkhill/project-folders/${OWN}`),
      );

      await pickNow('2402.00');
      expect(postSpy).not.toHaveBeenCalled();
      expect(store.get(projectChoiceAtom)).toEqual(PROJECTS[1]);
      expect(screen.getByTestId('route-project')).toHaveTextContent(OWN);
      expect(screen.getByTestId('blocked')).toHaveTextContent('false');
    });

    it('drops an official folder scope for "No project"', async () => {
      draft.conversation = {
        conversationId: Constants.NEW_CONVO,
        chatProjectId: FOLDER,
      } as TConversation;
      const store = createStore();
      renderGate(store, { chatProjectId: FOLDER });
      await waitFor(() => expect(store.get(projectChoiceAtom)).toEqual(PROJECTS[0]));

      await pickNow('none');
      expect(store.get(projectChoiceAtom)).toBe('none');
      expect(draft.conversation?.chatProjectId).toBeNull();
      expect(screen.getByTestId('route-project')).toHaveTextContent('');
      expect(postSpy).not.toHaveBeenCalled();
    });

    it('still lets the chat send when the folder cannot be resolved', async () => {
      postSpy.mockRejectedValue(httpError(503));
      const store = createStore();
      renderGate(store);

      await pickNow('2401.00');
      await waitFor(() => expect(store.get(projectScopePendingAtom)).toBe(false));
      expect(screen.getByTestId('blocked')).toHaveTextContent('false');
      expect(store.get(projectChoiceAtom)).toEqual(PROJECTS[0]);
      expect(draft.conversation?.chatProjectId).toBeUndefined();
      expect(screen.getByTestId('route-project')).toHaveTextContent('');
    });
  });
});
