import React from 'react';
import { createStore, Provider } from 'jotai';
import { Constants } from 'librechat-data-provider';
import { act, renderHook } from '@testing-library/react';
import { submissionByIndex } from '@librechat/chat/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { TConversation, TSubmission } from 'librechat-data-provider';
import { projectChoiceAtom, projectPromptAtom, projectRequiredAtom } from '../store';
import { canSubmitProject, useProjectSubmission } from '../submission';
import useTurnServices from '~/hooks/Chat/services';

/**
 * Guards CUSTOMIZATIONS.md §6 on the path production runs: since v0.8.9 `useChatHelpers` calls
 * the package's `useTurns` with the raw submission atom and `host.useTurnServices`, so the
 * project choice must ride on that atom and on `services.ts`'s `canSubmit`. A wrapper around
 * `useTurns` elsewhere is dead code; if a merge drops the wiring, the last block fails.
 */
jest.mock('react-router-dom', () => ({ useNavigate: () => jest.fn() }));
jest.mock('~/hooks/Conversations/useGetConversation', () => () => () => null);
jest.mock('~/hooks/Files/useDiscardPastedFiles', () => () => jest.fn());
jest.mock('~/hooks/Files/useSetFilesToDelete', () => () => jest.fn());
jest.mock('~/hooks/Files/useFileHandling', () => ({ cancelUploads: jest.fn() }));
jest.mock('~/hooks/Input/useUserKey', () => () => ({ getExpiry: () => undefined }));
jest.mock('~/hooks/Agents/useCodeWorkspace', () => () => ({ mode: 'off', readInputs: jest.fn() }));
jest.mock('~/hooks/Agents/useCodeApprovalMode', () => () => ({ readInputs: jest.fn() }));
jest.mock('~/Providers/AgentsMapContext', () => ({ useAgentsMapContext: () => ({}) }));
jest.mock('~/Providers/ChatSettingsContext', () => ({
  useChatSettings: () => ({
    isTemporary: false,
    config: { loaded: true },
    auth: { user: undefined },
    getEphemeralAgent: () => null,
    addedConversation: null,
  }),
}));
jest.mock('~/hooks/Chat/ask/guards', () => ({ isTargetReady: () => true }));

type JotaiStore = ReturnType<typeof createStore>;

const PROJECT = { number: '2401.00', name: 'Main St Bridge' };

const submission = (conversationId: string | null) =>
  ({
    conversation: { conversationId },
    endpointOption: { endpoint: 'agents' },
  }) as unknown as TSubmission;

const sent = (store: JotaiStore, index = 0) =>
  store.get(submissionByIndex(index))?.endpointOption as Record<string, unknown> | undefined;

function wrapperFor(store: JotaiStore) {
  const queryClient = new QueryClient();
  return function Wrapper({ children }: { children: React.ReactNode }) {
    return (
      <QueryClientProvider client={queryClient}>
        <Provider store={store}>{children}</Provider>
      </QueryClientProvider>
    );
  };
}

describe('useProjectSubmission', () => {
  const mount = (store: JotaiStore, index = 0) =>
    renderHook(() => useProjectSubmission(store, index), { wrapper: wrapperFor(store) });

  it("stamps the choice on a new chat's submission inside the write", () => {
    const store = createStore();
    store.set(projectRequiredAtom, true);
    store.set(projectChoiceAtom, PROJECT);
    mount(store);

    act(() => store.set(submissionByIndex(0), submission(null)));
    expect(sent(store)).toEqual({ endpoint: 'agents', parkhillProject: '2401.00' });

    act(() => store.set(submissionByIndex(0), submission(Constants.NEW_CONVO)));
    expect(sent(store)?.parkhillProject).toBe('2401.00');
  });

  it('sends "none" for an explicit "No project"', () => {
    const store = createStore();
    store.set(projectChoiceAtom, 'none');
    mount(store);
    act(() => store.set(submissionByIndex(0), submission(null)));
    expect(sent(store)?.parkhillProject).toBe('none');
  });

  it('leaves existing chats, unset choices and cleared submissions alone', () => {
    const store = createStore();
    mount(store);
    const plain = submission(null);
    act(() => store.set(submissionByIndex(0), plain));
    expect(store.get(submissionByIndex(0))).toBe(plain);

    store.set(projectChoiceAtom, PROJECT);
    const existing = submission('c1');
    act(() => store.set(submissionByIndex(0), existing));
    expect(store.get(submissionByIndex(0))).toBe(existing);

    act(() => store.set(submissionByIndex(0), null));
    expect(store.get(submissionByIndex(0))).toBeNull();
  });

  it('only watches its own pane and stops on unmount', () => {
    const store = createStore();
    store.set(projectChoiceAtom, PROJECT);
    const { unmount } = mount(store, 0);

    act(() => store.set(submissionByIndex(1), submission(null)));
    expect(sent(store, 1)?.parkhillProject).toBeUndefined();

    unmount();
    act(() => store.set(submissionByIndex(0), submission(null)));
    expect(sent(store)?.parkhillProject).toBeUndefined();
  });
});

describe('canSubmitProject', () => {
  it('refuses a new chat without a required choice and flags the prompt', () => {
    const store = createStore();
    store.set(projectRequiredAtom, true);
    expect(canSubmitProject(store, { conversationId: null } as unknown as TConversation)).toBe(
      false,
    );
    expect(store.get(projectPromptAtom)).toBe(true);
    expect(canSubmitProject(store, { conversationId: 'c1' } as TConversation)).toBe(true);
  });
});

describe('useTurnServices (the services production passes to useTurns)', () => {
  const mount = (store: JotaiStore) =>
    renderHook(() => useTurnServices({ index: 0, conversation: null }), {
      wrapper: wrapperFor(store),
    });

  it('refuses a new chat until a project is chosen', () => {
    const store = createStore();
    store.set(projectRequiredAtom, true);
    const { result } = mount(store);
    const newConvo = { conversationId: Constants.NEW_CONVO } as TConversation;

    expect(result.current.canSubmit?.(newConvo)).toBe(false);
    store.set(projectChoiceAtom, PROJECT);
    expect(result.current.canSubmit?.(newConvo)).toBe(true);
  });

  it('sends the choice with the submission useTurns publishes', () => {
    const store = createStore();
    store.set(projectChoiceAtom, PROJECT);
    mount(store);
    act(() => store.set(submissionByIndex(0), submission(null)));
    expect(sent(store)?.parkhillProject).toBe('2401.00');
  });
});
