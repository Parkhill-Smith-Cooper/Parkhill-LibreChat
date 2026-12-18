// GitBook client for the Parkhill Docs MCP server (Parkhill fork).
//
// Everything here is scoped to one published GitBook site. The API token can
// read every space in the organization, including drafts, archives and
// personal spaces, so each read checks that its space belongs to the site.

const API_URL = 'https://api.gitbook.com/v1';
const REQUEST_TIMEOUT_MS = 20_000;
/** How long the site's space list is reused before it is fetched again. */
const SITE_TTL_MS = 10 * 60_000;
/** Organization search pages read per query, ~10 hits each, before giving up on filling `limit`. */
const MAX_SEARCH_PAGES = 5;
const MAX_SNIPPETS = 2;
const SNIPPET_CHARS = 300;
/** Longer pages are cut here so one page cannot fill the model's context. */
const MAX_PAGE_CHARS = 60_000;

/** A failure whose message is safe to show the model and the user. */
export class DocsError extends Error {
  constructor(message, status) {
    super(message);
    this.name = 'DocsError';
    this.status = status;
  }
}

const STATUS_MESSAGES = {
  401: 'GitBook rejected the API token. Ask IT to renew GITBOOK_API_TOKEN.',
  403: 'The GitBook API token is not allowed to read this.',
  404: 'GitBook has no such page or space.',
  429: 'GitBook is rate-limiting requests. Try again in a minute.',
};

const normalize = (text) => text.trim().toLowerCase();

const trimSnippet = (text) => {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > SNIPPET_CHARS ? `${flat.slice(0, SNIPPET_CHARS)}…` : flat;
};

/**
 * Maps every space on the site to its title, group and URL prefix. A section's
 * path is omitted when it is the site's default section, and a site-space's
 * path when it is its section's default variant, which is how GitBook builds
 * published URLs. The first placement of a space wins.
 */
export function mapSiteSpaces(structure) {
  const spaces = new Map();
  const add = (siteSpace, prefixParts, group) => {
    const space = siteSpace.space;
    if (!space?.id || spaces.has(space.id)) {
      return;
    }
    const parts = [...prefixParts];
    if (!siteSpace.default && siteSpace.path) {
      parts.push(siteSpace.path);
    }
    spaces.set(space.id, {
      id: space.id,
      title: space.title ?? space.id,
      group,
      prefix: parts.join('/'),
    });
  };
  const addSection = (section, groupTitle) => {
    const prefix = section.default || !section.path ? [] : [section.path];
    const group = [groupTitle, section.title].filter(Boolean).join(' › ');
    for (const siteSpace of section.siteSpaces ?? []) {
      add(siteSpace, prefix, group);
    }
  };

  if (structure?.type === 'siteSpaces') {
    for (const siteSpace of structure.structure ?? []) {
      add(siteSpace, [], '');
    }
    return spaces;
  }
  for (const node of structure?.structure ?? []) {
    if (node.object === 'site-section-group') {
      for (const section of node.sections ?? []) {
        addSection(section, node.title);
      }
    } else {
      addSection(node, '');
    }
  }
  return spaces;
}

export function createDocs({
  token,
  orgId,
  siteId,
  apiUrl = API_URL,
  fetchImpl = fetch,
  now = Date.now,
}) {
  let site = null;
  let siteLoadedAt = 0;
  let pending = null;

  async function request(path) {
    let response;
    try {
      response = await fetchImpl(`${apiUrl}${path}`, {
        headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch {
      throw new DocsError('GitBook could not be reached. Try again shortly.');
    }
    if (!response.ok) {
      const message =
        STATUS_MESSAGES[response.status] ?? `GitBook returned HTTP ${response.status}.`;
      throw new DocsError(message, response.status);
    }
    return response.json();
  }

  async function findSiteUrl() {
    let page;
    do {
      const query = new URLSearchParams({ limit: '100' });
      if (page) {
        query.set('page', page);
      }
      const result = await request(`/orgs/${encodeURIComponent(orgId)}/sites?${query}`);
      const match = result.items?.find((item) => item.id === siteId);
      if (match) {
        return match.urls?.published ?? null;
      }
      page = result.next?.page;
    } while (page);
    throw new DocsError(
      `GitBook site ${siteId} is not in organization ${orgId}. Check GITBOOK_SITE_ID.`,
    );
  }

  async function fetchSite() {
    const structurePath = `/orgs/${encodeURIComponent(orgId)}/sites/${encodeURIComponent(siteId)}/structure`;
    const [structure, publishedUrl] = await Promise.all([request(structurePath), findSiteUrl()]);
    const baseUrl = publishedUrl ? publishedUrl.replace(/\/+$/, '') : null;
    return { baseUrl, spaces: mapSiteSpaces(structure) };
  }

  /** The site's spaces, cached for SITE_TTL_MS. Concurrent callers share one fetch; failures are not cached. */
  async function loadSite() {
    if (site && now() - siteLoadedAt < SITE_TTL_MS) {
      return site;
    }
    pending ??= fetchSite()
      .then((loaded) => {
        site = loaded;
        siteLoadedAt = now();
        return loaded;
      })
      .finally(() => {
        pending = null;
      });
    return pending;
  }

  const pageUrl = (loaded, space, path) => {
    if (!loaded.baseUrl) {
      return null;
    }
    return [loaded.baseUrl, space.prefix, path].filter(Boolean).join('/');
  };

  /** Spaces matching a title or id: exact matches first, else every title containing the text. */
  function resolveSpaces(loaded, filter) {
    const wanted = normalize(filter);
    const all = [...loaded.spaces.values()];
    const exact = all.filter(
      (space) => space.id === filter.trim() || normalize(space.title) === wanted,
    );
    if (exact.length) {
      return exact;
    }
    const partial = all.filter((space) => normalize(space.title).includes(wanted));
    if (partial.length) {
      return partial;
    }
    throw new DocsError(
      `No Parkhill Docs space matches "${filter}". Call list_spaces to see them.`,
    );
  }

  function toHit(loaded, space, page) {
    const snippets = (page.sections ?? [])
      .map((section) => [section.title, section.body].filter(Boolean).join(': '))
      .filter(Boolean)
      .slice(0, MAX_SNIPPETS)
      .map(trimSnippet);
    return {
      spaceId: space.id,
      space: space.title,
      pageId: page.id,
      title: page.title,
      breadcrumb: (page.ancestors ?? []).map((ancestor) => ancestor.title).filter(Boolean),
      url: pageUrl(loaded, space, page.path),
      snippets,
    };
  }

  async function searchPages(path, query, limit, collect) {
    let page;
    for (let read = 0; read < MAX_SEARCH_PAGES; read++) {
      const params = new URLSearchParams({ query });
      if (page) {
        params.set('page', page);
      }
      const result = await request(`${path}?${params}`);
      collect(result.items ?? []);
      page = result.next?.page;
      if (!page || collect.count() >= limit) {
        return;
      }
    }
  }

  async function search({ query, space, limit = 10 }) {
    const loaded = await loadSite();
    const hits = [];
    const seen = new Set();
    const push = (spaceInfo, page) => {
      if (page?.id && !seen.has(page.id) && hits.length < limit) {
        seen.add(page.id);
        hits.push(toHit(loaded, spaceInfo, page));
      }
    };

    if (space) {
      const targets = resolveSpaces(loaded, space);
      const perSpace = await Promise.all(
        targets.map(async (target) => {
          const pages = [];
          const collect = (items) => pages.push(...items);
          collect.count = () => pages.length;
          await searchPages(
            `/spaces/${encodeURIComponent(target.id)}/search`,
            query,
            limit,
            collect,
          );
          return { target, pages };
        }),
      );
      for (const { target, pages } of perSpace) {
        for (const page of pages) {
          push(target, page);
        }
      }
      return hits;
    }

    // Organization search covers every space; keep only those published on the site.
    const collect = (items) => {
      for (const item of items) {
        const spaceInfo = loaded.spaces.get(item.id);
        if (!spaceInfo) {
          continue;
        }
        for (const page of item.pages ?? []) {
          push(spaceInfo, page);
        }
      }
    };
    collect.count = () => hits.length;
    await searchPages(`/orgs/${encodeURIComponent(orgId)}/search`, query, limit, collect);
    return hits;
  }

  /** Finds the space and in-space path for a published URL, preferring the longest matching prefix. */
  function parseUrl(loaded, url) {
    let parsed;
    try {
      parsed = new URL(url);
    } catch {
      throw new DocsError('That is not a valid URL.');
    }
    const base = loaded.baseUrl ? new URL(loaded.baseUrl) : null;
    if (!base || parsed.host !== base.host) {
      throw new DocsError(`Only ${loaded.baseUrl ?? 'Parkhill Docs'} links can be read.`);
    }
    const basePath = base.pathname.replace(/\/+$/, '');
    const path = parsed.pathname.slice(basePath.length).replace(/^\/+|\/+$/g, '');
    const candidates = [...loaded.spaces.values()].sort(
      (a, b) => b.prefix.length - a.prefix.length,
    );
    for (const space of candidates) {
      if (!space.prefix) {
        return { space, path };
      }
      if (path === space.prefix || path.startsWith(`${space.prefix}/`)) {
        return { space, path: path.slice(space.prefix.length).replace(/^\/+/, '') };
      }
    }
    throw new DocsError('That link is not a page in Parkhill Docs.');
  }

  async function readPage({ spaceId, pageId, url }) {
    const loaded = await loadSite();
    let space;
    let contentPath;
    if (url) {
      const parsed = parseUrl(loaded, url);
      space = parsed.space;
      contentPath = `content/path/${encodeURIComponent(parsed.path)}`;
    } else if (spaceId && pageId) {
      space = loaded.spaces.get(spaceId);
      if (!space) {
        throw new DocsError(`Space ${spaceId} is not part of Parkhill Docs.`);
      }
      contentPath = `content/page/${encodeURIComponent(pageId)}`;
    } else {
      throw new DocsError('Pass either url, or both spaceId and pageId.');
    }

    const page = await request(
      `/spaces/${encodeURIComponent(space.id)}/${contentPath}?format=markdown`,
    );
    const markdown = page.markdown ?? '';
    const truncated = markdown.length > MAX_PAGE_CHARS;
    return {
      spaceId: space.id,
      space: space.title,
      pageId: page.id,
      title: page.title,
      url: pageUrl(loaded, space, page.path),
      markdown: truncated ? markdown.slice(0, MAX_PAGE_CHARS) : markdown,
      truncated,
      subpages: (page.pages ?? [])
        .filter((child) => child.type !== 'link')
        .map((child) => ({ pageId: child.id, title: child.title })),
    };
  }

  async function listSpaces() {
    const loaded = await loadSite();
    return [...loaded.spaces.values()].map((space) => ({
      spaceId: space.id,
      title: space.title,
      group: space.group,
      url: loaded.baseUrl ? [loaded.baseUrl, space.prefix].filter(Boolean).join('/') : null,
    }));
  }

  return { search, readPage, listSpaces };
}
