const GRAPH_BASE = 'https://graph.microsoft.com/v1.0';

/** Graph recommends simple PUT uploads only up to 4 MiB; larger files go through a session. */
export const SIMPLE_UPLOAD_LIMIT: number = 4 * 1024 * 1024;

/** Upload-session chunks must be a multiple of 320 KiB; 10 MiB is 32 of them. */
export const UPLOAD_CHUNK_SIZE: number = 32 * 320 * 1024;

export type OneDriveErrorCode =
  | 'not_connected'
  | 'not_found'
  | 'forbidden'
  | 'not_a_file'
  | 'too_large'
  | 'file_not_found'
  | 'invalid_request'
  | 'graph_error';

/** A failure the tool reports back to the model by stable code; never carries Graph payloads. */
export class OneDriveError extends Error {
  readonly code: OneDriveErrorCode;
  readonly status?: number;

  constructor(code: OneDriveErrorCode, message: string, status?: number) {
    super(message);
    this.name = 'OneDriveError';
    this.code = code;
    this.status = status;
  }
}

export interface DriveItem {
  id: string;
  name: string;
  size?: number;
  webUrl?: string;
  file?: { mimeType?: string };
  folder?: { childCount?: number };
  '@microsoft.graph.downloadUrl'?: string;
}

export interface GraphClient {
  getItem(driveId: string | undefined, itemId: string): Promise<DriveItem>;
  download(item: DriveItem, driveId: string | undefined, maxBytes: number): Promise<Buffer>;
  upload(input: {
    driveId?: string;
    folderId: string;
    name: string;
    contentType: string;
    buffer: Buffer;
  }): Promise<DriveItem>;
}

type Fetch = typeof globalThis.fetch;

function drivePath(driveId: string | undefined): string {
  return driveId ? `/drives/${encodeURIComponent(driveId)}` : '/me/drive';
}

function itemPath(driveId: string | undefined, itemId: string): string {
  const id = itemId === 'root' ? 'root' : `items/${encodeURIComponent(itemId)}`;
  return `${drivePath(driveId)}/${id}`;
}

function failure(status: number, what: string): OneDriveError {
  if (status === 401) {
    return new OneDriveError(
      'not_connected',
      'The Microsoft 365 sign-in expired. Reconnect Microsoft 365, then try again.',
      status,
    );
  }
  if (status === 403) {
    return new OneDriveError('forbidden', `Access to the ${what} was denied.`, status);
  }
  if (status === 404) {
    return new OneDriveError('not_found', `The ${what} was not found.`, status);
  }
  if (status === 413) {
    return new OneDriveError('too_large', `The ${what} is too large.`, status);
  }
  return new OneDriveError(
    'graph_error',
    `Microsoft Graph returned ${status} for the ${what}.`,
    status,
  );
}

async function readCapped(response: Response, maxBytes: number): Promise<Buffer> {
  const declared = Number(response.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > maxBytes) {
    throw new OneDriveError('too_large', `The file is larger than ${maxBytes} bytes.`);
  }
  if (!response.body) {
    return Buffer.alloc(0);
  }
  const chunks: Buffer[] = [];
  let total = 0;
  const reader = response.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) {
      break;
    }
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel();
      throw new OneDriveError('too_large', `The file is larger than ${maxBytes} bytes.`);
    }
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks, total);
}

/**
 * Minimal Microsoft Graph client for one user's OneDrive. The access token is read per
 * call, so a token that expires mid-conversation is picked up again after reconnecting.
 */
export function createGraphClient({
  fetch,
  getAccessToken,
}: {
  fetch: Fetch;
  getAccessToken: () => Promise<string>;
}): GraphClient {
  const call = async (path: string, init: RequestInit = {}): Promise<Response> => {
    const token = await getAccessToken();
    const headers = new Headers(init.headers);
    headers.set('Authorization', `Bearer ${token}`);
    return fetch(`${GRAPH_BASE}${path}`, { ...init, headers });
  };

  const getItem: GraphClient['getItem'] = async (driveId, itemId) => {
    const response = await call(itemPath(driveId, itemId));
    if (!response.ok) {
      throw failure(response.status, 'OneDrive item');
    }
    return (await response.json()) as DriveItem;
  };

  const download: GraphClient['download'] = async (item, driveId, maxBytes) => {
    /* The pre-authenticated URL needs no Authorization header, which keeps the bearer
     * token off the storage host Graph would otherwise redirect to. */
    const preauthorized = item['@microsoft.graph.downloadUrl'];
    const response = preauthorized
      ? await fetch(preauthorized)
      : await call(`${itemPath(driveId, item.id)}/content`);
    if (!response.ok) {
      throw failure(response.status, 'file content');
    }
    return readCapped(response, maxBytes);
  };

  const uploadSmall = async (input: Parameters<GraphClient['upload']>[0]): Promise<DriveItem> => {
    const target = `${itemPath(input.driveId, input.folderId)}:/${encodeURIComponent(input.name)}:/content`;
    const response = await call(`${target}?@microsoft.graph.conflictBehavior=rename`, {
      method: 'PUT',
      headers: { 'Content-Type': input.contentType },
      body: new Uint8Array(input.buffer),
    });
    if (!response.ok) {
      throw failure(response.status, 'upload');
    }
    return (await response.json()) as DriveItem;
  };

  const uploadSession = async (input: Parameters<GraphClient['upload']>[0]): Promise<DriveItem> => {
    const target = `${itemPath(input.driveId, input.folderId)}:/${encodeURIComponent(input.name)}:/createUploadSession`;
    const created = await call(target, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ item: { '@microsoft.graph.conflictBehavior': 'rename' } }),
    });
    if (!created.ok) {
      throw failure(created.status, 'upload session');
    }
    const { uploadUrl } = (await created.json()) as { uploadUrl?: string };
    if (!uploadUrl) {
      throw new OneDriveError('graph_error', 'Microsoft Graph returned no upload URL.');
    }

    const total = input.buffer.length;
    for (let start = 0; start < total; start += UPLOAD_CHUNK_SIZE) {
      const end = Math.min(start + UPLOAD_CHUNK_SIZE, total);
      /* The session URL is pre-authenticated; Graph rejects chunks that carry a bearer token. */
      const response = await fetch(uploadUrl, {
        method: 'PUT',
        headers: {
          'Content-Length': String(end - start),
          'Content-Range': `bytes ${start}-${end - 1}/${total}`,
        },
        body: new Uint8Array(input.buffer.subarray(start, end)),
      });
      if (!response.ok) {
        await fetch(uploadUrl, { method: 'DELETE' }).catch(() => undefined);
        throw failure(response.status, 'upload');
      }
      if (end === total) {
        return (await response.json()) as DriveItem;
      }
    }
    throw new OneDriveError('graph_error', 'The upload session ended without a file.');
  };

  const upload: GraphClient['upload'] = (input) =>
    input.buffer.length <= SIMPLE_UPLOAD_LIMIT ? uploadSmall(input) : uploadSession(input);

  return { getItem, download, upload };
}
