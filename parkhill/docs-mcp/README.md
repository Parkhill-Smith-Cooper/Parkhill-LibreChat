# Parkhill Docs MCP server

Lets LibreChat search and read [Parkhill Docs](https://docs.parkhill.com/), the published
GitBook site. It runs as a stdio server inside the LibreChat container (`parkhill-docs` in
`librechat.yaml`); there is no sidecar.

## Tools

| Tool | What it does |
| --- | --- |
| `search_docs` | One search across every space on the site. Optional `space` (title or id) narrows it. Returns page title, breadcrumb, `spaceId`, `pageId`, docs.parkhill.com link and a matching snippet. |
| `read_page` | A page as Markdown, by `spaceId` + `pageId` or by a docs.parkhill.com `url`. Lists subpages; cuts pages over 60,000 characters. |
| `list_spaces` | The site's spaces with their group (Standards, Modeling & Documentation, …) and link. |

## Why our own server

- `gitbook-mcp` searches one space per call and needs a default space, so models stalled on
  "No space ID provided". The site publishes 41 of the organization's ~100 spaces.
- GitBook's organization search covers every space in one call. This server keeps only hits
  from spaces on the site, reading the site structure (cached 10 minutes), so spaces added to
  or removed from the site need no config change.
- The site's built-in `https://docs.parkhill.com/~gitbook/mcp` is behind visitor auth (401),
  so LibreChat cannot use it.

## Access

The API token is shared: every LibreChat user can read the whole site, and GitBook sees the
token, not the person. The token can also read spaces that are **not** on the site (drafts,
archives, personal spaces), so every search hit, page id and link is checked against the
site's space list before anything is returned. A read-only personal token is enough.

## Configuration

| Variable | |
| --- | --- |
| `GITBOOK_API_TOKEN` | Read-only personal access token. Store as a secret. |
| `GITBOOK_ORGANIZATION_ID` | `-MGExNM-5Ke1so7rdqO_` |
| `GITBOOK_SITE_ID` | `site_6HNHM` (Parkhill Docs). Not `site_hLpVi`, which is Parkhill Public Docs. |

## Run locally

```sh
node --test parkhill/docs-mcp/docs.test.mjs
GITBOOK_API_TOKEN=... GITBOOK_ORGANIZATION_ID=... GITBOOK_SITE_ID=... node parkhill/docs-mcp/main.mjs
```

The second command speaks MCP on stdin/stdout; LibreChat starts it the same way.
