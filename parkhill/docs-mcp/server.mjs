// Parkhill Docs MCP server (Parkhill fork): search and read the published
// GitBook site over stdio. See README.md for why this replaces gitbook-mcp.

import { z } from 'zod';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { DocsError, createDocs } from './docs.mjs';

const INSTRUCTIONS = `Parkhill Docs holds Parkhill's internal how-to guides and standards: Revit, AutoCAD/Civil 3D, drawing standards, visualization, productivity apps and more.
Use search_docs first, then read_page on the best hits before answering. Answer from the page content, not from general knowledge, and link the pages you used.
If someone pastes a Parkhill Docs link, call read_page with its url.`;

const text = (value) => ({ content: [{ type: 'text', text: value }] });

const failure = (error) => {
  const message = error instanceof DocsError ? error.message : 'Parkhill Docs failed unexpectedly.';
  if (!(error instanceof DocsError)) {
    console.error('docs-mcp:', error);
  }
  return { ...text(`Error: ${message}`), isError: true };
};

export function formatHits(query, hits) {
  if (!hits.length) {
    return `No Parkhill Docs pages match "${query}". Try different words or another space.`;
  }
  return hits
    .map((hit, index) => {
      const place = [hit.space, ...hit.breadcrumb].join(' › ');
      const lines = [
        `${index + 1}. ${hit.title} (${place})`,
        `   spaceId: ${hit.spaceId}, pageId: ${hit.pageId}`,
      ];
      if (hit.url) {
        lines.push(`   url: ${hit.url}`);
      }
      for (const snippet of hit.snippets) {
        lines.push(`   match: ${snippet}`);
      }
      return lines.join('\n');
    })
    .join('\n\n');
}

export function formatPage(page) {
  const header = [
    `Page: ${page.title}`,
    `Space: ${page.space} (spaceId: ${page.spaceId}, pageId: ${page.pageId})`,
  ];
  if (page.url) {
    header.push(`URL: ${page.url}`);
  }
  const parts = [header.join('\n'), page.markdown || '(This page has no text.)'];
  if (page.truncated) {
    parts.push('[Page truncated: it is too long to return in full.]');
  }
  if (page.subpages.length) {
    const list = page.subpages
      .map((child) => `- ${child.title} (pageId: ${child.pageId})`)
      .join('\n');
    parts.push(`Subpages:\n${list}`);
  }
  return parts.join('\n\n');
}

export function formatSpaces(spaces) {
  return spaces
    .map((space) => {
      const group = space.group ? ` [${space.group}]` : '';
      const url = space.url ? ` ${space.url}` : '';
      return `- ${space.title}${group} (spaceId: ${space.spaceId})${url}`;
    })
    .join('\n');
}

export function createServer(docs) {
  const server = new McpServer(
    { name: 'parkhill-docs', version: '1.0.0' },
    { instructions: INSTRUCTIONS },
  );

  server.registerTool(
    'search_docs',
    {
      title: 'Search Parkhill Docs',
      description:
        'Search every guide on Parkhill Docs (docs.parkhill.com) at once. Returns matching pages with their spaceId, pageId, link and a matching snippet. Pass `space` to search only one area, such as "Revit".',
      inputSchema: {
        query: z.string().trim().min(1).describe('What to look for, in a few keywords.'),
        space: z
          .string()
          .trim()
          .min(1)
          .optional()
          .describe(
            'Optional space title or spaceId to search within, e.g. "Revit". See list_spaces.',
          ),
        limit: z
          .number()
          .int()
          .min(1)
          .max(20)
          .optional()
          .describe('Most pages to return. Default 10.'),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ query, space, limit }) => {
      try {
        return text(formatHits(query, await docs.search({ query, space, limit })));
      } catch (error) {
        return failure(error);
      }
    },
  );

  server.registerTool(
    'read_page',
    {
      title: 'Read a Parkhill Docs page',
      description:
        'Return the full content of one Parkhill Docs page as Markdown. Pass the spaceId and pageId from search_docs, or a docs.parkhill.com url.',
      inputSchema: {
        spaceId: z.string().trim().min(1).optional().describe('spaceId from search_docs.'),
        pageId: z.string().trim().min(1).optional().describe('pageId from search_docs.'),
        url: z
          .string()
          .trim()
          .url()
          .optional()
          .describe('A Parkhill Docs page link, instead of the ids.'),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async (args) => {
      try {
        return text(formatPage(await docs.readPage(args)));
      } catch (error) {
        return failure(error);
      }
    },
  );

  server.registerTool(
    'list_spaces',
    {
      title: 'List Parkhill Docs spaces',
      description: 'List the spaces (guide areas) on Parkhill Docs, with their group and link.',
      inputSchema: {},
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async () => {
      try {
        return text(formatSpaces(await docs.listSpaces()));
      } catch (error) {
        return failure(error);
      }
    },
  );

  return server;
}

export async function main(env = process.env) {
  const missing = ['GITBOOK_API_TOKEN', 'GITBOOK_ORGANIZATION_ID', 'GITBOOK_SITE_ID'].filter(
    (name) => !env[name],
  );
  if (missing.length) {
    console.error(`docs-mcp: missing ${missing.join(', ')}`);
    process.exit(1);
  }
  const docs = createDocs({
    token: env.GITBOOK_API_TOKEN,
    orgId: env.GITBOOK_ORGANIZATION_ID,
    siteId: env.GITBOOK_SITE_ID,
  });
  await createServer(docs).connect(new StdioServerTransport());
}
