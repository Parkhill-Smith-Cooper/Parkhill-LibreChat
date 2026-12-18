/**
 * Parkhill fork guard (CUSTOMIZATIONS.md §15): the Tool Library lists a manifest tool only
 * when the startup catalog (`loadAndFormatTools`) has it. If a merge drops the OneDrive
 * line from `start/tools.js`, the tools still run but can no longer be added to an agent.
 */
const path = require('path');
const { listAvailableTools, getOneDriveCatalogTools } = require('@librechat/api');
const manifest = require('~/app/clients/tools/manifest.json');
const { loadAndFormatTools } = require('../tools');

const TOOLS = ['onedrive_import', 'onedrive_save'];
const directory = path.resolve(__dirname, '../../../../app/clients/tools/structured');

describe('Parkhill: OneDrive tools reach the Tool Library', () => {
  it('are in the startup tool catalog and in the agents tool listing', () => {
    const catalog = loadAndFormatTools({ directory });
    for (const tool of TOOLS) {
      expect(catalog[tool]).toBeDefined();
    }

    const listed = listAvailableTools({ manifest, toolkits: [], toolDefinitions: catalog }).map(
      (entry) => entry.pluginKey,
    );
    for (const tool of TOOLS) {
      expect(listed).toContain(tool);
    }
  });

  it('respects filteredTools and includedTools', () => {
    expect(getOneDriveCatalogTools([], ['onedrive_save']).map((t) => t.function.name)).toEqual([
      'onedrive_import',
    ]);
    expect(getOneDriveCatalogTools(['calculator'], []).map((t) => t.function.name)).toEqual([]);
  });
});
