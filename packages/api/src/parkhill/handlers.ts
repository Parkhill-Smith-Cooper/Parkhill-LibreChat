import { logger } from '@librechat/data-schemas';

import type { Request, Response } from 'express';
import type { ProjectFolders } from './folders';
import type { ProjectCatalog } from './fabric';

import { getSafeErrorMetadata } from '~/utils/errors';

export const PROJECTS_UNAVAILABLE = 'PROJECTS_UNAVAILABLE';
export const FOLDER_LOOKUP_FAILED = 'FOLDER_LOOKUP_FAILED';
export const PROJECT_NOT_FOUND = 'PROJECT_NOT_FOUND';
export const INVALID_PROJECT = 'INVALID_PROJECT';

const MAX_PROJECT_NUMBER_LENGTH = 200;

const OBJECT_ID_PATTERN = /^[a-f\d]{24}$/i;

type RequestUser = { user?: { id?: string; _id?: { toString(): string } } };
type FolderRequest = Request<{ chatProjectId: string }> & RequestUser;
type EnsureFolderRequest = Request<Record<string, string>, unknown, { projectNumber?: unknown }> &
  RequestUser;

export function createParkhillProjectHandlers(deps: {
  catalog: ProjectCatalog | null;
  folders?: ProjectFolders;
}): {
  listProjects: (req: Request, res: Response) => Promise<Response>;
  getFolderProject: (req: FolderRequest, res: Response) => Promise<Response>;
  ensureProjectFolder: (req: EnsureFolderRequest, res: Response) => Promise<Response>;
} {
  async function listProjects(_req: Request, res: Response): Promise<Response> {
    if (!deps.catalog) {
      return res.status(200).json({ enabled: false, projects: [] });
    }
    try {
      const projects = await deps.catalog.getProjects();
      return res.status(200).json({ enabled: true, projects });
    } catch (error) {
      logger.error('[parkhill] Failed to load project list', getSafeErrorMetadata(error));
      return res.status(503).json({ enabled: true, error: PROJECTS_UNAVAILABLE });
    }
  }

  /** Official project a Projects-section folder stands for; `null` for a user-made folder. */
  async function getFolderProject(req: FolderRequest, res: Response): Promise<Response> {
    const user = req.user?.id ?? req.user?._id?.toString();
    const { chatProjectId } = req.params;
    if (!deps.catalog || !deps.folders || !user || !OBJECT_ID_PATTERN.test(chatProjectId)) {
      return res.status(200).json({ projectNumber: null });
    }
    try {
      const projectNumber = await deps.folders.findNumberForFolder(user, chatProjectId);
      return res.status(200).json({ projectNumber });
    } catch (error) {
      logger.error('[parkhill] Failed to read project folder link', getSafeErrorMetadata(error));
      return res.status(500).json({ error: FOLDER_LOOKUP_FAILED });
    }
  }

  /**
   * The user's Projects-section folder for an official project, created on first use. The
   * client scopes the new-chat draft to it before sending, so the chat is listed in the folder
   * from its first frame. `chatProjectId: null` when the feature is off.
   */
  async function ensureProjectFolder(req: EnsureFolderRequest, res: Response): Promise<Response> {
    const user = req.user?.id ?? req.user?._id?.toString();
    if (!user) {
      return res.status(401).json({ error: 'UNAUTHORIZED' });
    }
    const raw = req.body?.projectNumber;
    const projectNumber = typeof raw === 'string' ? raw.trim() : '';
    if (!projectNumber || projectNumber.length > MAX_PROJECT_NUMBER_LENGTH) {
      return res.status(400).json({ error: INVALID_PROJECT });
    }
    if (!deps.catalog || !deps.folders) {
      return res.status(200).json({ chatProjectId: null });
    }
    let project: Awaited<ReturnType<ProjectCatalog['findProject']>>;
    try {
      project = await deps.catalog.findProject(projectNumber);
    } catch (error) {
      logger.warn('[parkhill] Project list unavailable for folder', getSafeErrorMetadata(error));
      return res.status(503).json({ error: PROJECTS_UNAVAILABLE });
    }
    if (!project) {
      return res.status(404).json({ error: PROJECT_NOT_FOUND });
    }
    try {
      const chatProjectId = await deps.folders.ensureFolder(user, project);
      return res.status(200).json({ chatProjectId });
    } catch (error) {
      logger.error('[parkhill] Failed to ensure project folder', getSafeErrorMetadata(error));
      return res.status(500).json({ error: FOLDER_LOOKUP_FAILED });
    }
  }

  return { listProjects, getFolderProject, ensureProjectFolder };
}
