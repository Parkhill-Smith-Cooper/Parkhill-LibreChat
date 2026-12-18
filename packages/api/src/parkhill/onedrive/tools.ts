import sharp from 'sharp';
import { randomUUID } from 'crypto';
import { logger } from '@librechat/data-schemas';
import { tool } from '@librechat/agents/langchain/tools';
import type { DynamicStructuredTool } from '@librechat/agents/langchain/tools';
import type { ImportArtifact, OneDriveToolName } from './definitions';
import type { GraphClient } from './graph';
import {
  ONEDRIVE_TOOL_NAMES,
  ONEDRIVE_IMPORT_TOOL,
  ONEDRIVE_ARTIFACT_KEY,
  ONEDRIVE_TOOL_DEFINITIONS,
} from './definitions';
import { MCPTokenStorage, ReauthenticationRequiredError } from '~/mcp/oauth/tokens';
import { OneDriveError, createGraphClient } from './graph';
import { getSafeErrorMetadata } from '~/utils/errors';
import { resolveDownloadPath } from '~/storage/path';

const DEFAULT_SERVER_NAME = 'outlook-mcp';
const DEFAULT_MAX_MB = 50;
/** A file generated earlier in the same turn is saved by a callback that may still be running. */
const FILE_WAIT_ATTEMPTS = 8;
const FILE_WAIT_MS = 1500;

const IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);

export interface OneDriveConfig {
  /** The MCP server whose Microsoft sign-in (scope Files.ReadWrite) these tools reuse. */
  serverName: string;
  maxBytes: number;
  /** Adds both tools to every agent or chat that uses `serverName`. */
  autoAdd: boolean;
}

/** Env-configured so the fork adds no field to upstream's `configSchema`. */
export function getOneDriveConfig(env: NodeJS.ProcessEnv = process.env): OneDriveConfig {
  const maxMb = Number(env.PARKHILL_ONEDRIVE_MAX_MB);
  return {
    serverName: env.PARKHILL_ONEDRIVE_MCP_SERVER?.trim() || DEFAULT_SERVER_NAME,
    maxBytes: (Number.isFinite(maxMb) && maxMb > 0 ? maxMb : DEFAULT_MAX_MB) * 1024 * 1024,
    autoAdd: env.PARKHILL_ONEDRIVE_AUTO_ADD?.trim().toLowerCase() !== 'false',
  };
}

/** Matches the `_mcp_` delimiter in `librechat-data-provider`'s `Constants`. */
const MCP_DELIMITER = '_mcp_';

/**
 * An agent's tool list with the OneDrive tools appended when it already uses the
 * Microsoft 365 MCP server, so nobody has to add them by hand. Returns the same array
 * when nothing changes.
 */
export function withOneDriveTools<T extends string[] | null | undefined>(
  tools: T,
  config: OneDriveConfig = getOneDriveConfig(),
): T | string[] {
  if (!config.autoAdd || !tools?.length) {
    return tools;
  }
  const suffix = `${MCP_DELIMITER}${config.serverName}`;
  if (!tools.some((tool) => typeof tool === 'string' && tool.endsWith(suffix))) {
    return tools;
  }
  const missing = ONEDRIVE_TOOL_NAMES.filter((name) => !tools.includes(name));
  return missing.length > 0 ? [...tools, ...missing] : tools;
}

/** The fields of a stored chat file these tools read and write. */
export interface ChatFile {
  file_id: string;
  filename: string;
  type?: string;
  bytes?: number;
  width?: number;
  height?: number;
  source?: string;
  filepath: string;
  storageKey?: string | null;
}

export interface StoreChatFileInput {
  file_id: string;
  filename: string;
  type: string;
  bytes: number;
  buffer: Buffer;
  width?: number;
  height?: number;
}

type FindToken = Parameters<typeof MCPTokenStorage.getTokens>[0]['findToken'];
type Filter = Record<string, unknown>;

export interface OneDriveToolDeps {
  userId: string;
  conversationId?: string;
  config: OneDriveConfig;
  fetch: typeof globalThis.fetch;
  findToken: FindToken;
  /** Saves the bytes through the app's file strategy and creates the file record. */
  storeFile: (input: StoreChatFileInput) => Promise<ChatFile>;
  /** The file strategy's download stream for a stored path. */
  getDownloadStream: (source: string, path: string) => Promise<NodeJS.ReadableStream>;
  getFiles: (filter: Filter, sort: null, select: Filter) => Promise<ChatFile[] | null>;
  getMessages: (
    filter: Filter,
    select: string,
  ) => Promise<Array<{ files?: unknown[]; attachments?: unknown[] }> | null>;
  /** Overrides the Graph client; tests pass a fake. */
  graph?: GraphClient;
  sleep?: (ms: number) => Promise<void>;
}

/** Reads the user's stored Microsoft sign-in for the configured MCP server. */
export function createOneDriveTokenGetter({
  userId,
  serverName,
  findToken,
}: {
  userId: string;
  serverName: string;
  findToken: FindToken;
}): () => Promise<string> {
  return async () => {
    try {
      const tokens = await MCPTokenStorage.getTokens({ userId, serverName, findToken });
      if (tokens?.access_token) {
        return tokens.access_token;
      }
    } catch (error) {
      if (!(error instanceof ReauthenticationRequiredError)) {
        throw error;
      }
    }
    throw new OneDriveError(
      'not_connected',
      'Microsoft 365 is not connected, or its sign-in expired. Ask the user to connect Microsoft 365 from the MCP servers menu, then try again.',
    );
  };
}

/** Drops the stored `<file_id>-` prefix and the characters OneDrive rejects in a name. */
function cleanName(name: string): string {
  const cleaned = Array.from(
    name
      .replace(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}-/i, '')
      .replace(/["*:<>?/\\|]/g, '_'),
    (char) => (char.charCodeAt(0) < 32 ? '_' : char),
  )
    .join('')
    .trim();
  return cleaned || 'file';
}

async function readStream(stream: NodeJS.ReadableStream, maxBytes: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of stream as AsyncIterable<Buffer | string>) {
    const buffer = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
    total += buffer.length;
    if (total > maxBytes) {
      throw new OneDriveError('too_large', `The file is larger than ${maxBytes} bytes.`);
    }
    chunks.push(buffer);
  }
  return Buffer.concat(chunks, total);
}

async function measureImage(
  buffer: Buffer,
  type: string,
): Promise<{ width: number; height: number } | null> {
  if (!IMAGE_TYPES.has(type)) {
    return null;
  }
  try {
    const { width, height } = await sharp(buffer).metadata();
    return width && height ? { width, height } : null;
  } catch {
    return null;
  }
}

function fileIdsOf(entries: unknown[] | undefined): string[] {
  const ids: string[] = [];
  for (const entry of entries ?? []) {
    const id = (entry as { file_id?: unknown } | null)?.file_id;
    if (typeof id === 'string') {
      ids.push(id);
    }
  }
  return ids;
}

function describeError(error: unknown, action: string): string {
  if (error instanceof OneDriveError) {
    return `Could not ${action} (${error.code}): ${error.message}`;
  }
  logger.error(`[parkhill/onedrive] ${action} failed`, getSafeErrorMetadata(error));
  return `Could not ${action} because of an unexpected error. Try again later.`;
}

function formatSize(bytes: number): string {
  return bytes >= 1024 * 1024
    ? `${(bytes / (1024 * 1024)).toFixed(1)} MB`
    : `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

/** Builds one of the two OneDrive tools for a request. */
export function createOneDriveTool(
  name: OneDriveToolName,
  deps: OneDriveToolDeps,
): DynamicStructuredTool {
  const graph =
    deps.graph ??
    createGraphClient({
      fetch: deps.fetch,
      getAccessToken: createOneDriveTokenGetter({
        userId: deps.userId,
        serverName: deps.config.serverName,
        findToken: deps.findToken,
      }),
    });
  const sleep = deps.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
  const definition = ONEDRIVE_TOOL_DEFINITIONS[name];

  if (name === ONEDRIVE_IMPORT_TOOL) {
    return tool(
      async (input: { item_id: string; drive_id?: string }): Promise<[string, ImportArtifact]> => {
        try {
          const item = await graph.getItem(input.drive_id, input.item_id);
          if (item.folder || !item.file) {
            throw new OneDriveError('not_a_file', `"${item.name}" is a folder, not a file.`);
          }
          if (item.size != null && item.size > deps.config.maxBytes) {
            throw new OneDriveError(
              'too_large',
              `"${item.name}" is ${formatSize(item.size)}; the limit is ${formatSize(deps.config.maxBytes)}.`,
            );
          }
          const buffer = await graph.download(item, input.drive_id, deps.config.maxBytes);
          const type = item.file.mimeType || 'application/octet-stream';
          const dimensions = await measureImage(buffer, type);
          const file = await deps.storeFile({
            file_id: randomUUID(),
            filename: cleanName(item.name),
            type,
            bytes: buffer.length,
            buffer,
            ...(dimensions ?? {}),
          });
          const lines = [
            `Imported "${file.filename}" (${type}, ${formatSize(buffer.length)}) into the chat.`,
            `file_id: "${file.file_id}"`,
          ];
          if (dimensions) {
            lines.push(
              `It is an image (${dimensions.width}x${dimensions.height}). Pass this file_id in image_ids to edit or reference it with an image tool.`,
            );
          }
          return [lines.join('\n'), { [ONEDRIVE_ARTIFACT_KEY]: file }];
        } catch (error) {
          return [describeError(error, 'import the OneDrive file'), undefined];
        }
      },
      {
        name,
        description: definition.description,
        schema: definition.schema,
        responseFormat: 'content_and_artifact',
      },
    ) as unknown as DynamicStructuredTool;
  }

  const findById = async (fileId: string): Promise<ChatFile | undefined> => {
    for (let attempt = 0; attempt < FILE_WAIT_ATTEMPTS; attempt++) {
      const [file] =
        (await deps.getFiles({ user: deps.userId, file_id: fileId }, null, { text: 0 })) ?? [];
      if (file) {
        return file;
      }
      await sleep(FILE_WAIT_MS);
    }
    return undefined;
  };

  const findByName = async (
    filename: string,
    conversationId: string | undefined,
  ): Promise<ChatFile | undefined> => {
    if (!conversationId) {
      return undefined;
    }
    const messages =
      (await deps.getMessages({ conversationId, user: deps.userId }, 'files attachments')) ?? [];
    const ids = messages.flatMap((m) => [...fileIdsOf(m.files), ...fileIdsOf(m.attachments)]);
    if (ids.length === 0) {
      return undefined;
    }
    const files =
      (await deps.getFiles({ user: deps.userId, file_id: { $in: ids } }, null, { text: 0 })) ?? [];
    const wanted = filename.trim().toLowerCase();
    const matches = files.filter(
      (f) => f.filename.toLowerCase() === wanted || cleanName(f.filename).toLowerCase() === wanted,
    );
    return matches[matches.length - 1];
  };

  return tool(
    async (
      input: {
        file_id?: string;
        filename?: string;
        folder_id: string;
        drive_id?: string;
        name?: string;
      },
      runConfig?: { configurable?: { thread_id?: unknown } },
    ): Promise<string> => {
      try {
        if (!input.file_id && !input.filename) {
          throw new OneDriveError(
            'invalid_request',
            'Give the file_id or filename of a chat file.',
          );
        }
        const file = input.file_id
          ? await findById(input.file_id)
          : await findByName(
              input.filename as string,
              typeof runConfig?.configurable?.thread_id === 'string'
                ? runConfig.configurable.thread_id
                : deps.conversationId,
            );
        if (!file) {
          throw new OneDriveError(
            'file_not_found',
            'No chat file of yours matches that id or name in this conversation.',
          );
        }
        if (file.bytes != null && file.bytes > deps.config.maxBytes) {
          throw new OneDriveError(
            'too_large',
            `"${file.filename}" is ${formatSize(file.bytes)}; the limit is ${formatSize(deps.config.maxBytes)}.`,
          );
        }
        const stream = await deps.getDownloadStream(
          file.source ?? 'local',
          resolveDownloadPath(file),
        );
        const buffer = await readStream(stream, deps.config.maxBytes);
        const saved = await graph.upload({
          driveId: input.drive_id,
          folderId: input.folder_id,
          name: cleanName(input.name || file.filename),
          contentType: file.type || 'application/octet-stream',
          buffer,
        });
        return [
          `Saved "${saved.name}" (${formatSize(buffer.length)}) to OneDrive.`,
          `item_id: "${saved.id}"`,
          saved.webUrl ? `link: ${saved.webUrl}` : '',
        ]
          .filter(Boolean)
          .join('\n');
      } catch (error) {
        return describeError(error, 'save the file to OneDrive');
      }
    },
    {
      name,
      description: definition.description,
      schema: definition.schema,
    },
  ) as unknown as DynamicStructuredTool;
}
