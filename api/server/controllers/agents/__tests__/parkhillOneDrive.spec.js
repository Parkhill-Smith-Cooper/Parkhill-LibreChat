/**
 * Parkhill fork guard (CUSTOMIZATIONS.md §15): the OneDrive tools must stay registered
 * after an upstream merge. If a merge drops the manifest entries, the `handleTools`
 * constructors or the tool-end callback hook, one of these fails. Keep ours.
 */
const fs = require('fs');
const path = require('path');

jest.mock('@librechat/data-schemas', () => ({
  logger: { error: jest.fn(), debug: jest.fn(), warn: jest.fn(), info: jest.fn() },
}));
jest.mock('@librechat/api', () => ({
  getOneDriveAttachment: jest.requireActual('@librechat/api').getOneDriveAttachment,
  getImageAttachmentContent: jest.fn(() => []),
  isCodeArtifactToolOutput: jest.fn(() => false),
  writeGuarded: jest.fn(),
}));
jest.mock('~/server/services/Files/Citations', () => ({ processFileCitations: jest.fn() }));
jest.mock('~/server/services/Files/Code/process', () => ({
  processCodeOutput: jest.fn(),
  runPreviewFinalize: jest.fn(),
}));
jest.mock('~/server/services/Files/process', () => ({ saveBase64Image: jest.fn() }));

const { createToolEndCallback } = require('../callbacks');
const manifest = require('~/app/clients/tools/manifest.json');

const TOOLS = ['onedrive_import', 'onedrive_save'];

describe('Parkhill: OneDrive tools stay wired in', () => {
  it('lists both tools in the tool manifest', () => {
    const keys = manifest.map((entry) => entry.pluginKey);
    for (const tool of TOOLS) {
      expect(keys).toContain(tool);
    }
  });

  it('builds both tools in handleTools', () => {
    const source = fs.readFileSync(
      path.resolve(__dirname, '../../../../app/clients/tools/util/handleTools.js'),
      'utf8',
    );
    for (const tool of TOOLS) {
      expect(source).toContain(`${tool}: () => createParkhillOneDriveTool('${tool}'`);
    }
  });

  it('attaches an imported file to the reply', async () => {
    const artifactPromises = [];
    const callback = createToolEndCallback({
      req: { user: { id: 'u1' } },
      res: { headersSent: false },
      artifactPromises,
    });
    const file = { file_id: 'f1', filename: 'Lobby.png', filepath: '/x', user: 'u1' };

    await callback(
      {
        output: {
          name: 'onedrive_import',
          tool_call_id: 'call-1',
          artifact: { parkhill_onedrive_file: file },
        },
      },
      { run_id: 'msg-1', thread_id: 'convo-1' },
    );

    expect(artifactPromises).toHaveLength(1);
    await expect(artifactPromises[0]).resolves.toEqual({
      ...file,
      messageId: 'msg-1',
      toolCallId: 'call-1',
      conversationId: 'convo-1',
    });
  });
});
