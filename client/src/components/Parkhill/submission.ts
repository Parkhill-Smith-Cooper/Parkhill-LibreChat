import { useEffect } from 'react';
import { submissionByIndex } from '@librechat/chat/react';
import type { TConversation, TSubmission } from 'librechat-data-provider';
import type { useStore } from 'jotai';
import { getParkhillProjectField, PARKHILL_PROJECT_FIELD } from './store';

type JotaiStore = ReturnType<typeof useStore>;

/**
 * Parkhill fork (CUSTOMIZATIONS.md §6): refuses a new chat's send until a project is chosen,
 * and flags the gate so it can say why. Composed into the host's `TurnServices.canSubmit`.
 */
export function canSubmitProject(store: JotaiStore, conversation: TConversation | null): boolean {
  return getParkhillProjectField(store, conversation?.conversationId ?? null) !== false;
}

/** The submission with the project choice on its `endpointOption`, or `null` when unchanged. */
export function withProjectField(
  store: JotaiStore,
  submission: TSubmission | null,
): TSubmission | null {
  if (submission?.endpointOption == null || PARKHILL_PROJECT_FIELD in submission.endpointOption) {
    return null;
  }
  const field = getParkhillProjectField(store, submission.conversation?.conversationId ?? null);
  if (field === false || field.parkhillProject == null) {
    return null;
  }
  return { ...submission, endpointOption: { ...submission.endpointOption, ...field } };
}

/**
 * Parkhill fork (CUSTOMIZATIONS.md §6): carries the choice to the server as `parkhillProject`.
 * `useTurns` publishes the submission through the pane's atom, which the request is built from
 * after the next render; this subscription runs inside that write, so the stamped submission is
 * the one sent. `createPayload` spreads `endpointOption` into the request body.
 */
export function useProjectSubmission(store: JotaiStore, index: number): void {
  useEffect(() => {
    const submissionAtom = submissionByIndex(index);
    return store.sub(submissionAtom, () => {
      const stamped = withProjectField(store, store.get(submissionAtom));
      if (stamped != null) {
        store.set(submissionAtom, stamped);
      }
    });
  }, [store, index]);
}
