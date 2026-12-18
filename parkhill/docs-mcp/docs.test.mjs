import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createDocs, mapSiteSpaces } from './docs.mjs';
import { createServer } from './server.mjs';

const ORG = 'org1';
const SITE = 'site_docs';
const TOKEN = 'secret-token';

const siteSpace = (id, title, path, isDefault = true) => ({
  object: 'site-space',
  path,
  default: isDefault,
  space: { object: 'space', id, title },
});

const STRUCTURE = {
  type: 'sections',
  structure: [
    {
      object: 'site-section',
      title: 'Home',
      path: 'home',
      default: true,
      siteSpaces: [siteSpace('home', 'Home', 'home')],
    },
    {
      object: 'site-section-group',
      title: 'Modeling',
      sections: [
        {
          object: 'site-section',
          title: 'Revit',
          path: 'revit',
          default: false,
          siteSpaces: [siteSpace('revit', 'Revit', 'revit-guides')],
        },
        {
          object: 'site-section',
          title: 'Rhino',
          path: 'rhino',
          default: false,
          siteSpaces: [
            siteSpace('rhino8', 'Rhino 8', 'v8'),
            siteSpace('rhino7', 'Rhino 7', 'v7', false),
          ],
        },
      ],
    },
  ],
};

const searchItem = (spaceId, ...pages) => ({
  type: 'space',
  id: spaceId,
  pages: pages.map((id) => ({
    id,
    title: `Page ${id}`,
    path: `guides/${id}`,
    ancestors: [{ title: 'Guides' }],
    sections: [{ title: '', body: `About ${id}` }],
  })),
});

/** A fake GitBook API. `routes` maps a path (no query) to a response body, or to a function of the URL. */
function fakeGitBook(routes) {
  const calls = [];
  const fetchImpl = async (input, init) => {
    const url = new URL(input);
    calls.push({ url, headers: init.headers });
    const path = url.pathname.replace(/^\/v1/, '');
    const route = routes[path];
    if (route === undefined) {
      return new Response('{"error":{"message":"not found: internal detail"}}', { status: 404 });
    }
    const body = typeof route === 'function' ? route(url) : route;
    if (body instanceof Response) {
      return body;
    }
    return Response.json(body);
  };
  return { fetchImpl, calls };
}

const baseRoutes = (extra = {}) => ({
  [`/orgs/${ORG}/sites/${SITE}/structure`]: STRUCTURE,
  [`/orgs/${ORG}/sites`]: {
    items: [
      { id: 'site_other', urls: { published: 'https://other.example.com/' } },
      { id: SITE, urls: { published: 'https://docs.example.com/' } },
    ],
  },
  ...extra,
});

const docsFor = (routes, now) => {
  const api = fakeGitBook(routes);
  const docs = createDocs({
    token: TOKEN,
    orgId: ORG,
    siteId: SITE,
    fetchImpl: api.fetchImpl,
    now,
  });
  return { docs, calls: api.calls };
};

test('mapSiteSpaces builds published prefixes from sections and variants', () => {
  const spaces = mapSiteSpaces(STRUCTURE);
  assert.deepEqual(
    [...spaces.values()].map(({ id, prefix, group }) => ({ id, prefix, group })),
    [
      { id: 'home', prefix: '', group: 'Home' },
      { id: 'revit', prefix: 'revit', group: 'Modeling › Revit' },
      { id: 'rhino8', prefix: 'rhino', group: 'Modeling › Rhino' },
      { id: 'rhino7', prefix: 'rhino/v7', group: 'Modeling › Rhino' },
    ],
  );
});

test('mapSiteSpaces handles a site without sections', () => {
  const spaces = mapSiteSpaces({
    type: 'siteSpaces',
    structure: [siteSpace('a', 'A', 'a'), siteSpace('b', 'B', 'b', false)],
  });
  assert.deepEqual(
    [...spaces.values()].map((space) => space.prefix),
    ['', 'b'],
  );
});

test('search keeps only spaces on the site and builds published links', async () => {
  const { docs, calls } = docsFor(
    baseRoutes({
      [`/orgs/${ORG}/search`]: { items: [searchItem('private', 'p1'), searchItem('revit', 'r1')] },
    }),
  );
  const hits = await docs.search({ query: 'key plan' });
  assert.deepEqual(hits, [
    {
      spaceId: 'revit',
      space: 'Revit',
      pageId: 'r1',
      title: 'Page r1',
      breadcrumb: ['Guides'],
      url: 'https://docs.example.com/revit/guides/r1',
      snippets: ['About r1'],
    },
  ]);
  assert.equal(calls.at(-1).headers.Authorization, `Bearer ${TOKEN}`);
});

test('search reads further result pages until it has enough site hits', async () => {
  const pages = {
    '': { items: [searchItem('private', 'p1')], next: { page: '1' } },
    1: { items: [searchItem('revit', 'r1')], next: { page: '2' } },
    2: { items: [searchItem('home', 'h1')], next: { page: '3' } },
  };
  const { docs, calls } = docsFor(
    baseRoutes({ [`/orgs/${ORG}/search`]: (url) => pages[url.searchParams.get('page') ?? ''] }),
  );
  const hits = await docs.search({ query: 'x', limit: 2 });
  assert.deepEqual(
    hits.map((hit) => hit.pageId),
    ['r1', 'h1'],
  );
  const searches = calls.filter((call) => call.url.pathname.endsWith('/search'));
  assert.equal(searches.length, 3, 'stops once the limit is reached');
});

test('search with a space filter searches that space directly', async () => {
  const { docs, calls } = docsFor(
    baseRoutes({ '/spaces/revit/search': { items: searchItem('revit', 'r1', 'r2').pages } }),
  );
  const hits = await docs.search({ query: 'x', space: 'REVIT', limit: 1 });
  assert.deepEqual(
    hits.map((hit) => hit.pageId),
    ['r1'],
  );
  assert.ok(calls.every((call) => !call.url.pathname.includes(`/orgs/${ORG}/search`)));
});

test('search rejects a space that is not on the site', async () => {
  const { docs } = docsFor(baseRoutes());
  await assert.rejects(
    docs.search({ query: 'x', space: 'private' }),
    /No Parkhill Docs space matches/,
  );
});

test('readPage by id refuses a space outside the site without calling GitBook for it', async () => {
  const { docs, calls } = docsFor(baseRoutes());
  await assert.rejects(
    docs.readPage({ spaceId: 'private', pageId: 'p1' }),
    /not part of Parkhill Docs/,
  );
  assert.ok(calls.every((call) => !call.url.pathname.includes('/spaces/private')));
});

test('readPage by url resolves the longest matching prefix and encodes the path', async () => {
  const { docs, calls } = docsFor(
    baseRoutes({
      '/spaces/rhino7/content/path/guides%2Fsetup': {
        id: 'pg',
        title: 'Setup',
        path: 'guides/setup',
        markdown: '# Setup',
        pages: [
          { id: 'c1', title: 'Child' },
          { id: 'l1', title: 'Link', type: 'link' },
        ],
      },
    }),
  );
  const page = await docs.readPage({ url: 'https://docs.example.com/rhino/v7/guides/setup' });
  assert.equal(page.spaceId, 'rhino7');
  assert.equal(page.url, 'https://docs.example.com/rhino/v7/guides/setup');
  assert.deepEqual(page.subpages, [{ pageId: 'c1', title: 'Child' }]);
  assert.equal(calls.at(-1).url.searchParams.get('format'), 'markdown');
});

test('readPage by url refuses other hosts', async () => {
  const { docs } = docsFor(baseRoutes());
  await assert.rejects(
    docs.readPage({ url: 'https://evil.example.com/revit/x' }),
    /Only https:\/\/docs.example.com/,
  );
});

test('readPage truncates very long pages', async () => {
  const { docs } = docsFor(
    baseRoutes({
      '/spaces/revit/content/page/big': {
        id: 'big',
        title: 'Big',
        path: 'big',
        markdown: 'x'.repeat(70_000),
      },
    }),
  );
  const page = await docs.readPage({ spaceId: 'revit', pageId: 'big' });
  assert.equal(page.truncated, true);
  assert.equal(page.markdown.length, 60_000);
});

test('the site is cached, shared between concurrent calls, and refreshed after its TTL', async () => {
  let clock = 0;
  const { docs, calls } = docsFor(baseRoutes(), () => clock);
  await Promise.all([docs.listSpaces(), docs.listSpaces()]);
  await docs.listSpaces();
  const structureCalls = () =>
    calls.filter((call) => call.url.pathname.endsWith('/structure')).length;
  assert.equal(structureCalls(), 1);
  clock = 11 * 60_000;
  await docs.listSpaces();
  assert.equal(structureCalls(), 2);
});

test('a failed site load is not cached', async () => {
  let fail = true;
  const routes = baseRoutes();
  const structure = routes[`/orgs/${ORG}/sites/${SITE}/structure`];
  routes[`/orgs/${ORG}/sites/${SITE}/structure`] = () =>
    fail ? new Response('', { status: 500 }) : structure;
  const { docs } = docsFor(routes);
  await assert.rejects(docs.listSpaces(), /HTTP 500/);
  fail = false;
  assert.equal((await docs.listSpaces()).length, 4);
});

test('an unknown site id names the setting to fix', async () => {
  const routes = baseRoutes();
  routes[`/orgs/${ORG}/sites`] = { items: [] };
  const { docs } = docsFor(routes);
  await assert.rejects(docs.listSpaces(), /Check GITBOOK_SITE_ID/);
});

test('API errors are mapped to safe messages without GitBook response text', async () => {
  const routes = baseRoutes();
  routes[`/orgs/${ORG}/sites/${SITE}/structure`] = new Response(
    '{"error":{"message":"token abc123 revoked"}}',
    {
      status: 401,
    },
  );
  const { docs } = docsFor(routes);
  await assert.rejects(docs.listSpaces(), (error) => {
    assert.match(error.message, /renew GITBOOK_API_TOKEN/);
    assert.doesNotMatch(error.message, /abc123/);
    return true;
  });
});

test('MCP tools return results, and errors as isError without internal details', async () => {
  const docs = {
    search: async () => [
      {
        spaceId: 'revit',
        space: 'Revit',
        pageId: 'r1',
        title: 'Key Plan',
        breadcrumb: ['Title Block'],
        url: 'https://docs.example.com/revit/key-plan',
        snippets: ['Loading'],
      },
    ],
    readPage: async () => {
      throw new Error('connect ECONNREFUSED 10.0.0.1 with token secret-token');
    },
    listSpaces: async () => [],
  };
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const server = createServer(docs);
  const client = new Client({ name: 'test', version: '0' });
  const originalError = console.error;
  console.error = () => {};
  try {
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    const tools = (await client.listTools()).tools.map((tool) => tool.name).sort();
    assert.deepEqual(tools, ['list_spaces', 'read_page', 'search_docs']);
    assert.match(client.getInstructions(), /search_docs first/);

    const found = await client.callTool({ name: 'search_docs', arguments: { query: 'key plan' } });
    assert.equal(found.isError, undefined);
    assert.match(
      found.content[0].text,
      /Key Plan \(Revit › Title Block\)[\s\S]*url: https:\/\/docs.example.com\/revit\/key-plan/,
    );

    const failed = await client.callTool({
      name: 'read_page',
      arguments: { spaceId: 'revit', pageId: 'r1' },
    });
    assert.equal(failed.isError, true);
    assert.equal(failed.content[0].text, 'Error: Parkhill Docs failed unexpectedly.');
  } finally {
    console.error = originalError;
    await client.close();
  }
});
