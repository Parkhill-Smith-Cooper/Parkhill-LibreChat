import { request, QueryKeys } from 'librechat-data-provider';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { ParkhillProject } from './store';

export type ParkhillProjectsResponse = {
  enabled: boolean;
  projects: ParkhillProject[];
};

export type ParkhillProjectFolderResponse = {
  projectNumber: string | null;
};

export type ParkhillEnsureFolderResponse = {
  /** `null` when the feature is off on the server. */
  chatProjectId: string | null;
};

/** Kept local so the fork does not edit upstream `keys.ts`. */
export const parkhillProjectsQueryKey = ['parkhillProjects'] as const;
export const parkhillProjectFolderQueryKey = (chatProjectId: string) =>
  ['parkhillProjectFolder', chatProjectId] as const;
export const parkhillEnsureFolderMutationKey = ['parkhillEnsureProjectFolder'] as const;

/** `true` when the server says the feature is on but the list is unavailable (503). */
export function isProjectsUnavailable(error: unknown): boolean {
  if (typeof error !== 'object' || error == null || !('response' in error)) {
    return false;
  }
  const { response } = error;
  return (
    typeof response === 'object' &&
    response != null &&
    'status' in response &&
    response.status === 503
  );
}

export const useParkhillProjectsQuery = () =>
  useQuery<ParkhillProjectsResponse>(
    parkhillProjectsQueryKey,
    () => request.get<ParkhillProjectsResponse>('/api/parkhill/projects'),
    {
      staleTime: 15 * 60 * 1000,
      cacheTime: 60 * 60 * 1000,
      refetchOnWindowFocus: false,
      retry: false,
    },
  );

/** Official project a Projects-section folder was created for (`null` for user-made folders). */
export const useParkhillProjectFolderQuery = (
  chatProjectId: string | undefined,
  enabled: boolean,
) =>
  useQuery<ParkhillProjectFolderResponse>(
    parkhillProjectFolderQueryKey(chatProjectId ?? ''),
    () =>
      request.get<ParkhillProjectFolderResponse>(
        `/api/parkhill/project-folders/${encodeURIComponent(chatProjectId ?? '')}`,
      ),
    {
      enabled: enabled && !!chatProjectId,
      staleTime: 5 * 60 * 1000,
      refetchOnWindowFocus: false,
      retry: false,
    },
  );

/**
 * The user's Projects-section folder for an official project, created on first use. Refreshes
 * the Projects list so a newly created folder shows up, and caches the folder's link so the
 * gate recognizes it as official without another request.
 */
export const useEnsureParkhillProjectFolderMutation = () => {
  const queryClient = useQueryClient();
  return useMutation<ParkhillEnsureFolderResponse, unknown, string>(
    parkhillEnsureFolderMutationKey,
    (projectNumber) => request.post('/api/parkhill/project-folders', { projectNumber }),
    {
      onSuccess: ({ chatProjectId }, projectNumber) => {
        if (!chatProjectId) {
          return;
        }
        queryClient.setQueryData<ParkhillProjectFolderResponse>(
          parkhillProjectFolderQueryKey(chatProjectId),
          { projectNumber },
        );
        queryClient.invalidateQueries([QueryKeys.projects]);
      },
    },
  );
};
