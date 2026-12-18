import sharp from 'sharp';
import { resolve } from 'path';
import { readFileSync } from 'fs';
import { Readable } from 'stream';
import type { ToolMessage } from '@librechat/agents/langchain/messages';
import type { ChatFile, OneDriveToolDeps, StoreChatFileInput } from './tools';
import type { DriveItem, GraphClient } from './graph';
import {
  ONEDRIVE_SAVE_TOOL,
  ONEDRIVE_ARTIFACT_KEY,
  ONEDRIVE_IMPORT_TOOL,
  getOneDriveAttachment,
} from './definitions';
import {
  withOneDriveTools,
  getOneDriveConfig,
  createOneDriveTool,
  createOneDriveTokenGetter,
} from './tools';
import { MCPTokenStorage, ReauthenticationRequiredError } from '~/mcp/oauth/tokens';
import { OneDriveError, UPLOAD_CHUNK_SIZE, createGraphClient } from './graph';
import { getToolDefinition } from '~/tools/registry/definitions';

const config = { serverName: 'outlook-mcp', maxBytes: 1024 * 1024, autoAdd: true };

function response(status: number, body: unknown) {
  const payload = body instanceof Uint8Array ? body : JSON.stringify(body);
  return new Response(payload as BodyInit, { status });
}

const asFetch = (mock: jest.Mock): typeof globalThis.fetch =>
  mock as unknown as typeof globalThis.fetch;

async function png(width = 4, height = 3): Promise<Buffer> {
  return sharp({
    create: { width, height, channels: 3, background: { r: 200, g: 100, b: 50 } },
  })
    .png()
    .toBuffer();
}

function fakeGraph(overrides: Partial<GraphClient> = {}): GraphClient {
  return {
    getItem: jest.fn(),
    download: jest.fn(),
    upload: jest.fn(),
    ...overrides,
  };
}

function deps(overrides: Partial<OneDriveToolDeps> = {}): OneDriveToolDeps {
  return {
    userId: 'user-1',
    conversationId: 'convo-1',
    config,
    fetch: asFetch(jest.fn()),
    findToken: jest.fn(),
    storeFile: jest.fn(async (input: StoreChatFileInput) => ({
      file_id: input.file_id,
      filename: input.filename,
      type: input.type,
      bytes: input.bytes,
      width: input.width,
      height: input.height,
      filepath: `/uploads/${input.file_id}`,
      source: 'azure_blob',
    })),
    getDownloadStream: jest.fn(async () => Readable.from([Buffer.from('render-bytes')])),
    getFiles: jest.fn(async () => []),
    getMessages: jest.fn(async () => []),
    sleep: jest.fn(async () => undefined),
    ...overrides,
  };
}

async function callTool(
  tool: ReturnType<typeof createOneDriveTool>,
  args: Record<string, unknown>,
): Promise<ToolMessage> {
  return (await tool.invoke({
    id: 'call-1',
    name: tool.name,
    args,
    type: 'tool_call',
  })) as ToolMessage;
}

describe('getOneDriveConfig', () => {
  it('defaults to the outlook-mcp sign-in, a 50 MB limit and auto-add', () => {
    expect(getOneDriveConfig({})).toEqual({
      serverName: 'outlook-mcp',
      maxBytes: 50 * 1024 * 1024,
      autoAdd: true,
    });
  });

  it('reads the server and limit from the environment', () => {
    expect(
      getOneDriveConfig({ PARKHILL_ONEDRIVE_MCP_SERVER: 'm365', PARKHILL_ONEDRIVE_MAX_MB: '5' }),
    ).toEqual({ serverName: 'm365', maxBytes: 5 * 1024 * 1024, autoAdd: true });
  });
});

describe('createOneDriveTokenGetter', () => {
  afterEach(() => jest.restoreAllMocks());

  it('returns the stored Microsoft access token', async () => {
    jest
      .spyOn(MCPTokenStorage, 'getTokens')
      .mockResolvedValue({ access_token: 'graph-token', token_type: 'Bearer', obtained_at: 0 });
    const getToken = createOneDriveTokenGetter({
      userId: 'u',
      serverName: 'outlook-mcp',
      findToken: jest.fn(),
    });
    await expect(getToken()).resolves.toBe('graph-token');
  });

  it('reports not_connected when the user must sign in again', async () => {
    jest
      .spyOn(MCPTokenStorage, 'getTokens')
      .mockRejectedValue(new ReauthenticationRequiredError('outlook-mcp', 'expired'));
    const getToken = createOneDriveTokenGetter({
      userId: 'u',
      serverName: 'outlook-mcp',
      findToken: jest.fn(),
    });
    await expect(getToken()).rejects.toMatchObject({ code: 'not_connected' });
  });

  it('lets storage outages through instead of calling them a missing sign-in', async () => {
    jest.spyOn(MCPTokenStorage, 'getTokens').mockRejectedValue(new Error('db down'));
    const getToken = createOneDriveTokenGetter({
      userId: 'u',
      serverName: 'outlook-mcp',
      findToken: jest.fn(),
    });
    await expect(getToken()).rejects.toThrow('db down');
  });
});

describe('createGraphClient', () => {
  const getAccessToken = async () => 'graph-token';

  it('downloads through the pre-authenticated URL without the bearer token', async () => {
    const fetch = jest.fn(async () => response(200, new Uint8Array([1, 2, 3])));
    const graph = createGraphClient({ fetch: asFetch(fetch), getAccessToken });
    const item: DriveItem = {
      id: 'i1',
      name: 'a.png',
      '@microsoft.graph.downloadUrl': 'https://tenant.sharepoint.com/download?tempauth=x',
    };

    const bytes = await graph.download(item, 'd1', 100);

    expect([...bytes]).toEqual([1, 2, 3]);
    expect(fetch).toHaveBeenCalledWith('https://tenant.sharepoint.com/download?tempauth=x');
  });

  it('rejects a download larger than the limit', async () => {
    const fetch = jest.fn(async () => response(200, new Uint8Array(10)));
    const graph = createGraphClient({ fetch: asFetch(fetch), getAccessToken });
    await expect(
      graph.download({ id: 'i1', name: 'a', '@microsoft.graph.downloadUrl': 'https://x' }, 'd1', 5),
    ).rejects.toMatchObject({ code: 'too_large' });
  });

  it('maps a 401 to not_connected and a 404 to not_found', async () => {
    const unauthorized = createGraphClient({
      fetch: asFetch(jest.fn(async () => response(401, {}))),
      getAccessToken,
    });
    await expect(unauthorized.getItem('d1', 'i1')).rejects.toMatchObject({
      code: 'not_connected',
    });
    const missing = createGraphClient({
      fetch: asFetch(jest.fn(async () => response(404, {}))),
      getAccessToken,
    });
    await expect(missing.getItem(undefined, 'i1')).rejects.toMatchObject({ code: 'not_found' });
  });

  it('uploads a small file with one PUT that renames on conflict', async () => {
    const fetch = jest.fn(async (_url: string, _init?: RequestInit) =>
      response(201, { id: 'new', name: 'render (1).png' }),
    );
    const graph = createGraphClient({ fetch: asFetch(fetch), getAccessToken });

    const saved = await graph.upload({
      driveId: 'd1',
      folderId: 'f1',
      name: 'render.png',
      contentType: 'image/png',
      buffer: Buffer.from('x'),
    });

    expect(saved.name).toBe('render (1).png');
    const [url, init] = fetch.mock.calls[0];
    expect(url).toBe(
      'https://graph.microsoft.com/v1.0/drives/d1/items/f1:/render.png:/content?@microsoft.graph.conflictBehavior=rename',
    );
    expect(init?.method).toBe('PUT');
    expect(new Headers(init?.headers).get('Authorization')).toBe('Bearer graph-token');
  });

  it('uploads a large file in ranged chunks without the bearer token', async () => {
    const total = UPLOAD_CHUNK_SIZE + 10;
    const fetch = jest.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith('createUploadSession')) {
        return response(200, { uploadUrl: 'https://upload.example/session' });
      }
      const range = new Headers(init?.headers).get('Content-Range');
      return range?.endsWith(`-${total - 1}/${total}`)
        ? response(201, { id: 'big', name: 'big.png' })
        : response(202, {});
    });
    const graph = createGraphClient({ fetch: asFetch(fetch), getAccessToken });

    const saved = await graph.upload({
      folderId: 'root',
      name: 'big.png',
      contentType: 'image/png',
      buffer: Buffer.alloc(total),
    });

    expect(saved.id).toBe('big');
    expect(fetch.mock.calls[0][0]).toBe(
      'https://graph.microsoft.com/v1.0/me/drive/root:/big.png:/createUploadSession',
    );
    const chunks = fetch.mock.calls.slice(1);
    expect(chunks).toHaveLength(2);
    for (const [, init] of chunks) {
      expect(new Headers(init?.headers).get('Authorization')).toBeNull();
    }
    expect(new Headers(chunks[1][1]?.headers).get('Content-Range')).toBe(
      `bytes ${UPLOAD_CHUNK_SIZE}-${total - 1}/${total}`,
    );
  });
});

describe('onedrive_import', () => {
  it('stores the file with its image size and returns it as an artifact', async () => {
    const image = await png(4, 3);
    const graph = fakeGraph({
      getItem: jest.fn(async () => ({
        id: 'i1',
        name: 'Lobby render.png',
        size: image.length,
        file: { mimeType: 'image/png' },
      })),
      download: jest.fn(async () => image),
    });
    const d = deps({ graph });

    const message = await callTool(createOneDriveTool(ONEDRIVE_IMPORT_TOOL, d), {
      item_id: 'i1',
      drive_id: 'd1',
    });

    const stored = (d.storeFile as jest.Mock).mock.calls[0][0] as StoreChatFileInput;
    expect(stored).toMatchObject({
      filename: 'Lobby render.png',
      type: 'image/png',
      bytes: image.length,
      width: 4,
      height: 3,
    });
    expect(message.content).toContain(`file_id: "${stored.file_id}"`);
    expect(message.content).toContain('image_ids');
    const artifact = message.artifact as Record<string, ChatFile>;
    expect(artifact[ONEDRIVE_ARTIFACT_KEY].file_id).toBe(stored.file_id);
  });

  it('stores a non-image without dimensions', async () => {
    const graph = fakeGraph({
      getItem: jest.fn(async () => ({
        id: 'i2',
        name: 'spec.pdf',
        size: 3,
        file: { mimeType: 'application/pdf' },
      })),
      download: jest.fn(async () => Buffer.from('pdf')),
    });
    const d = deps({ graph });

    const message = await callTool(createOneDriveTool(ONEDRIVE_IMPORT_TOOL, d), { item_id: 'i2' });

    const stored = (d.storeFile as jest.Mock).mock.calls[0][0] as StoreChatFileInput;
    expect(stored.width).toBeUndefined();
    expect(message.content).not.toContain('image_ids');
  });

  it('refuses a file over the limit before downloading it', async () => {
    const graph = fakeGraph({
      getItem: jest.fn(async () => ({
        id: 'i3',
        name: 'huge.png',
        size: config.maxBytes + 1,
        file: { mimeType: 'image/png' },
      })),
    });
    const d = deps({ graph });

    const message = await callTool(createOneDriveTool(ONEDRIVE_IMPORT_TOOL, d), { item_id: 'i3' });

    expect(message.content).toContain('(too_large)');
    expect(graph.download).not.toHaveBeenCalled();
    expect(message.artifact).toBeUndefined();
  });

  it('refuses a folder', async () => {
    const graph = fakeGraph({
      getItem: jest.fn(async () => ({ id: 'f', name: '04_outputs', folder: { childCount: 2 } })),
    });
    const message = await callTool(createOneDriveTool(ONEDRIVE_IMPORT_TOOL, deps({ graph })), {
      item_id: 'f',
    });
    expect(message.content).toContain('(not_a_file)');
  });

  it('tells the model to reconnect when the sign-in is gone', async () => {
    const graph = fakeGraph({
      getItem: jest.fn(async () => {
        throw new OneDriveError('not_connected', 'Microsoft 365 is not connected.');
      }),
    });
    const message = await callTool(createOneDriveTool(ONEDRIVE_IMPORT_TOOL, deps({ graph })), {
      item_id: 'i1',
    });
    expect(message.content).toContain('(not_connected)');
  });

  it('hides unexpected error details from the model', async () => {
    const graph = fakeGraph({
      getItem: jest.fn(async () => {
        throw new Error('secret connection string');
      }),
    });
    const message = await callTool(createOneDriveTool(ONEDRIVE_IMPORT_TOOL, deps({ graph })), {
      item_id: 'i1',
    });
    expect(message.content).toContain('unexpected error');
    expect(message.content).not.toContain('secret');
  });
});

describe('onedrive_save', () => {
  const generated: ChatFile = {
    file_id: '0b6f3a4e-1c2d-4e5f-8a9b-0c1d2e3f4a5b',
    filename: '0b6f3a4e-1c2d-4e5f-8a9b-0c1d2e3f4a5b-image_edit_oai_img_x.png',
    type: 'image/png',
    bytes: 12,
    filepath: 'https://blob/images/u/x.png',
    source: 'azure_blob',
  };

  it('uploads the owned chat file under its clean name', async () => {
    const graph = fakeGraph({
      upload: jest.fn(async () => ({
        id: 'new',
        name: 'image_edit_oai_img_x.png',
        webUrl: 'https://od/x',
      })),
    });
    const d = deps({ graph, getFiles: jest.fn(async () => [generated]) });

    const message = await callTool(createOneDriveTool(ONEDRIVE_SAVE_TOOL, d), {
      file_id: generated.file_id,
      folder_id: 'f1',
      drive_id: 'd1',
    });

    expect(d.getFiles).toHaveBeenCalledWith({ user: 'user-1', file_id: generated.file_id }, null, {
      text: 0,
    });
    expect(d.getDownloadStream).toHaveBeenCalledWith('azure_blob', generated.filepath);
    expect(graph.upload).toHaveBeenCalledWith({
      driveId: 'd1',
      folderId: 'f1',
      name: 'image_edit_oai_img_x.png',
      contentType: 'image/png',
      buffer: Buffer.from('render-bytes'),
    });
    expect(message.content).toContain('link: https://od/x');
  });

  it('waits for an image generated earlier in the same turn', async () => {
    const getFiles = jest
      .fn()
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValue([generated]);
    const graph = fakeGraph({ upload: jest.fn(async () => ({ id: 'new', name: 'r.png' })) });
    const d = deps({ graph, getFiles });

    const message = await callTool(createOneDriveTool(ONEDRIVE_SAVE_TOOL, d), {
      file_id: generated.file_id,
      folder_id: 'f1',
      name: 'Final render.png',
    });

    expect(getFiles).toHaveBeenCalledTimes(3);
    expect(message.content).toContain('Saved "r.png"');
  });

  it("finds a file by name among this conversation's files", async () => {
    const output: ChatFile = { ...generated, file_id: 'code-1', filename: 'chart.png' };
    const getMessages = jest.fn(async () => [
      { files: [{ file_id: 'upload-1' }], attachments: [{ file_id: 'code-1' }] },
    ]);
    const getFiles = jest.fn(async () => [output]);
    const graph = fakeGraph({ upload: jest.fn(async () => ({ id: 'n', name: 'chart.png' })) });
    const d = deps({ graph, getFiles, getMessages });

    await callTool(createOneDriveTool(ONEDRIVE_SAVE_TOOL, d), {
      filename: 'chart.png',
      folder_id: 'root',
    });

    expect(getMessages).toHaveBeenCalledWith(
      { conversationId: 'convo-1', user: 'user-1' },
      'files attachments',
    );
    expect(getFiles).toHaveBeenCalledWith(
      { user: 'user-1', file_id: { $in: ['upload-1', 'code-1'] } },
      null,
      { text: 0 },
    );
    expect(graph.upload).toHaveBeenCalled();
  });

  it('reports file_not_found for a file the user does not own', async () => {
    const graph = fakeGraph();
    const message = await callTool(createOneDriveTool(ONEDRIVE_SAVE_TOOL, deps({ graph })), {
      file_id: 'someone-elses',
      folder_id: 'f1',
    });
    expect(message.content).toContain('(file_not_found)');
    expect(graph.upload).not.toHaveBeenCalled();
  });

  it('asks for a file when neither id nor name is given', async () => {
    const message = await callTool(createOneDriveTool(ONEDRIVE_SAVE_TOOL, deps()), {
      folder_id: 'f1',
    });
    expect(message.content).toContain('(invalid_request)');
  });
});

describe('getOneDriveAttachment', () => {
  it('shapes an imported file like a reply attachment', () => {
    const file = { file_id: 'f1', filename: 'a.png', filepath: '/x' };
    expect(
      getOneDriveAttachment(
        { tool_call_id: 'call-1', artifact: { [ONEDRIVE_ARTIFACT_KEY]: file } },
        { run_id: 'msg-1', thread_id: 'convo-1' },
      ),
    ).toEqual({ ...file, messageId: 'msg-1', toolCallId: 'call-1', conversationId: 'convo-1' });
  });

  it('ignores other tool artifacts', () => {
    expect(getOneDriveAttachment({ artifact: { content: [] } }, {})).toBeNull();
    expect(getOneDriveAttachment({}, {})).toBeNull();
  });
});

describe('Parkhill guard: tool registry', () => {
  it('keeps both OneDrive tools in the definitions registry', () => {
    expect(getToolDefinition(ONEDRIVE_IMPORT_TOOL)).toMatchObject({
      toolType: 'builtin',
      responseFormat: 'content_and_artifact',
    });
    expect(getToolDefinition(ONEDRIVE_SAVE_TOOL)).toMatchObject({ toolType: 'builtin' });
  });
});

describe('withOneDriveTools', () => {
  const on = { ...config, autoAdd: true };

  it('adds both tools to an agent that uses the Microsoft 365 server', () => {
    expect(withOneDriveTools(['sys__server__sys_mcp_outlook-mcp', 'image_gen_oai'], on)).toEqual([
      'sys__server__sys_mcp_outlook-mcp',
      'image_gen_oai',
      ONEDRIVE_IMPORT_TOOL,
      ONEDRIVE_SAVE_TOOL,
    ]);
    expect(withOneDriveTools(['execute-tool_mcp_outlook-mcp'], on)).toContain(ONEDRIVE_SAVE_TOOL);
  });

  it('adds only the missing one and leaves other agents alone', () => {
    expect(withOneDriveTools(['list_mcp_outlook-mcp', ONEDRIVE_IMPORT_TOOL], on)).toEqual([
      'list_mcp_outlook-mcp',
      ONEDRIVE_IMPORT_TOOL,
      ONEDRIVE_SAVE_TOOL,
    ]);
    const unrelated = ['image_gen_oai', 'search_mcp_outlook-mcp-archive'];
    expect(withOneDriveTools(unrelated, on)).toBe(unrelated);
    expect(withOneDriveTools(undefined, on)).toBeUndefined();
  });

  it('can be turned off', () => {
    const tools = ['sys__server__sys_mcp_outlook-mcp'];
    expect(withOneDriveTools(tools, { ...on, autoAdd: false })).toBe(tools);
    expect(getOneDriveConfig({ PARKHILL_ONEDRIVE_AUTO_ADD: 'false' }).autoAdd).toBe(false);
  });

  it('Parkhill guard: initializeAgent still calls it', () => {
    const source = readFileSync(resolve(__dirname, '../../agents/initialize.ts'), 'utf8');
    expect(source).toContain('agent.tools = withOneDriveTools(agent.tools);');
  });
});
