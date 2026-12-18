# Parkhill LibreChat — Fork Customizations

This file is the single source of truth for **how this fork diverges from upstream
`danny-avila/LibreChat`**. Keep it updated whenever you add a customization, so that
merging upstream updates stays a 2-minute chore instead of an investigation.

> **Golden rule:** keep `main` as close to upstream as possible. Push every
> customization into **config, env, or bind-mounts** instead of editing tracked
> source files. Code edits are the only thing that conflicts on merge.

---

## Remotes

| Remote | URL |
|---|---|
| `origin` | `https://github.com/Parkhill-Smith-Cooper/Parkhill-LibreChat.git` (our fork) |
| `upstream` | `https://github.com/danny-avila/LibreChat.git` (community) |

---

## What we changed vs. upstream

### 1. Branding assets (committed to `main`)
These are deliberate binary/SVG replacements. They rarely conflict; if upstream ever
changes the same file, resolve by **keeping ours**.

- `client/public/assets/logo.svg`
- `client/public/assets/favicon-16x16.png`
- `client/public/assets/favicon-32x32.png`
- `client/public/assets/apple-touch-icon-180x180.png`
- `client/public/assets/og-image.png` (fork-only; the link-preview image, 1200×630)

`client/index.html` is the one tracked source file edited for branding, because link
previews (Teams, Slack, Outlook) read the HTML before any JS runs, and neither
`librechat.yaml` nor `APP_TITLE` reaches it. The head's `<title>`, `description` meta,
and the `og:*` / `twitter:card` metas say "Parkhill AI" and point `og:image` at
`https://ai.parkhill.com/assets/og-image.png`. On a conflict, take upstream's file and
re-apply those head lines; keep upstream's other changes.

The assets are injected into the running container via bind-mounts in
`docker-compose.override.yml` (git-ignored — see below), so they apply to prebuilt
images too, without a rebuild.

### 2. Runtime configuration (NOT in git — by design)
These hold environment-specific values and/or secrets and are git-ignored:

| File | Purpose | Where the real value lives |
|---|---|---|
| `.env` | Secrets + env (incl. `MONGO_URI` → Azure Cosmos DB) | Azure Key Vault in prod |
| `docker-compose.override.yml` | Branding bind-mounts, external Mongo wiring | Reference = `docker-compose.override.yml.example` |

`librechat.yaml` is the exception: it is listed in `.gitignore` (inherited from upstream)
but **force-added and tracked in this fork**, because `parkhill-deploy.yml` uploads it
from the git checkout to the Azure Files `config` share. An uncommitted change to it
never reaches production. Upstream does not track the file at all, so it can never
conflict on merge. Keep it tracked.

Notable `librechat.yaml` settings we rely on:
- `interface.customWelcome` — "Welcome to Parkhill AI!"
- `interface.privacyPolicy.externalUrl` / `interface.termsOfService.externalUrl` →
  `https://parkhill.red/page/1725/policies-and-security`
- `endpoints.agents.recursionLimit: 150` / `maxRecursionLimit: 300` — see §4.

`litellm.yaml` (repo root, fork-only, secret-free) configures the LiteLLM sidecar
behind the **"Auto"** entry in the model picker. `librechat.yaml` points a custom
endpoint `LiteLLM` at `http://localhost:4000/v1` and surfaces it through a
`modelSpecs` entry (`prioritize: true` + `default: true`, so every new chat starts on
Auto; users can still switch models within a chat). `litellm_hooks.py` (fork-only) sits
next to it and sends Auto chats with files to claude-opus-5-5 (§12). All three files
are uploaded to the `config` share by `parkhill-deploy.yml` and
`scripts/update-librechat-config.ps1`. Upstream has no such files, so they cannot conflict.

Auto's tiers are `gpt-6.1-terra` (simple), `claude-sonnet-5-5` (medium and fallback),
`claude-opus-5-5` (complex) and `claude-fable-5-2` (reasoning). `tier_boundaries.simple_medium`
is lowered from 0.15 to -0.05 because the router scores mostly software vocabulary: proposals,
building-code questions and engineering calculations score 0.0 and were all sent to the simple
tier. A model missing from the pinned LiteLLM's built-in model map needs an explicit
`max_tokens`, or Claude answers are cut off at 4096 tokens.

`fileConfig` in `librechat.yaml` raises upload and per-turn attachment limits to 750 MB
(upstream: 128 MB per turn). With any `fileConfig` present, the configured `fileSizeLimit`
replaces LibreChat's per-provider PDF caps (10 MB OpenAI-compatible, 32 MB Anthropic), so an
oversized file now fails at the provider rather than in LibreChat. `fileContextCharLimit`
raises the document text allowed per turn to 10,000,000 characters (upstream: 1,000,000). It
counts files from earlier messages, so a chat that passes it fails on every later turn.

### 3. Data layer
- MongoDB is **external**: Azure Cosmos DB (Mongo vCore). `MONGO_URI` uses
  `retryWrites=false` (required for Cosmos).
- The bundled `mongodb` container is **not used** in production (disable it in the
  override — see the "DISABLE THE MONGODB CONTAINER" stanza).

### 4. Agent step limit (config) + step-limit error copy (code)
Users were hitting `Recursion limit of 58 reached without hitting a stop condition`
mid-run. That is LangGraph's per-run step budget: the fork's own default is 50
(`packages/api/src/agents/config.ts`) plus 8 steps of steer/preemption headroom from
`@librechat/agents`. 50 steps is roughly 24 tool calls, which our MCP-heavy agents
(Rhino, SketchUp, Microsoft 365, Elastic) exhaust on real tasks.

**Config, no conflict risk** — `librechat.yaml` → `endpoints.agents`:
`recursionLimit: 150` (≈74 tool calls; subagents get `floor(150/3)` = 50 turns) with
`maxRecursionLimit: 300` as the ceiling any per-agent "Max Agent Steps" override is
clamped to. Per-agent tuning stays in the agent builder UI.

**Code, upstream-maintained files — resolve by keeping ours:**
- `client/src/components/Messages/Content/Error/index.tsx` — a `graphRecursionLimit`
  regex checked first inside upstream's `getLangChainErrorKey`, returning localized
  guidance instead of the raw LangGraph text. It matches the bare "Recursion limit of N
  reached" sentence too, which upstream's URL-based `parseLangChainErrorCode` does not.
  (Until v0.8.8 this lived in `Error.tsx`; upstream deleted that file and split it into
  the `Error/` folder, so the branch was re-applied there during the v0.8.8 merge.)
- `client/src/locales/en/translation.json` — the `com_error_recursion_limit` key.

Both are guarded by tests in
`client/src/components/Messages/Content/__tests__/Error.spec.tsx`, which resolve the key
against the real English catalog. If a merge drops either edit, those tests fail rather
than the regression reaching users — **do not delete them to make a merge go green.**

Since v0.8.8 upstream treats the step limit as a normal terminal state
(`isStepLimitError` in `packages/api/src/agents/errors.ts`): the turn is saved as
unfinished and the UI offers to continue, so the localized error is now mainly a fallback
for older persisted messages and paths that still surface the raw text. v0.8.8 also makes
the Responses API honour the resolved recursion limit, closing the gap previously noted
here.

### 5. Admin-only models (data, not code)

When a new frontier model ships we want admins to evaluate it before everyone gets it.
**No source files are involved** — the gate is a config override document in Mongo.

**Files:** `scripts/admin-models.json` (which models), `scripts/set-admin-models.ps1`
(applies it). Both tracked. The override itself lives in the `configs` collection.

**How it works.** This fork resolves config per request by principal: the YAML base, then
overrides for the user's role / groups / user id, merged by priority
(`packages/data-schemas/src/app/resolution.ts`, `packages/api/src/app/service.ts`). An
endpoint present only in the ADMIN role's override is absent from every non-admin's
resolved config, so it never reaches their model selector **and** `validateModel`
(`api/server/middleware/validateModel.js`) rejects it if requested directly — a real
gate, not just a hidden menu entry.

**Two traps worth remembering:**

- ❌ **`endpoints.anthropic.models.default` cannot gate the built-in endpoints.**
  `getAnthropicModels` / `getOpenAIModels` read `process.env.ANTHROPIC_MODELS` /
  `OPENAI_MODELS` and return before consulting the resolved config
  (`packages/api/src/endpoints/models.ts`). Those are process-global — every user gets
  the same list regardless of any override. Gated models must therefore live on a
  **custom** endpoint, which *is* resolved per user.
- ❌ **Don't use `modelSpecs` for this.** `endpoints.custom` is in `ARRAY_MERGE_KEYS`
  (merged by `name`), so an override appends cleanly. `modelSpecs.list` is not, so an
  override would replace the whole array — you would have to duplicate every public spec
  into the admin document and keep them in sync forever. The only `modelSpecs` entry in
  `librechat.yaml` is the public **Auto** spec (§2); the public model list comes from
  `ANTHROPIC_MODELS` / `OPENAI_MODELS` / `GOOGLE_MODELS` in `.env` plus the OpenRouter fetch.

**Gate a new model:** add its id to `models.default` in `scripts/admin-models.json`, keep
it **out** of `ANTHROPIC_MODELS` in `.env`, then
`./scripts/set-admin-models.ps1 -Token <jwt> -Action Apply -BaseUrl <prod-url>`.

**Promote it to everyone:** add the id to `ANTHROPIC_MODELS` in `.env`, remove it from
`admin-models.json`, re-apply. Demotion is the reverse.

**Auth — needs the token *and* the cookies.** `ALLOW_EMAIL_LOGIN=false` (Entra ID only), so
the script cannot sign in. Sign in as an admin, then DevTools → **Network** → any `/api/...`
request → Request Headers, and copy **both** from that same request:

- the value after `Authorization: Bearer ` → `-Token`
- the entire `Cookie:` value → `-Cookie`

The header alone returns **401**, and the reason is non-obvious: with
`OPENID_REUSE_TOKENS=true` the access token is **RS256, signed by Entra**. `requireJwtAuth`
(`api/server/middleware/requireJwtAuth.js`) only validates that with the `openidJwt`
passport strategy, and it decides to try that strategy from the `token_provider` /
`openid_user_id` **cookies** — not from the Authorization header. With no cookies it falls
back to the local HS256 `jwt` strategy, which cannot verify an Entra-signed token.

The access token lives in memory (an axios default header), *not* in localStorage — hence
the Network tab. Both values are short-lived; on a 401, reload and re-copy both.

Admins already hold the required `access:admin` + `manage:configs`; `seedSystemGrants`
grants every capability to the ADMIN role on boot.

⚠️ **This override is in Cosmos, not the Azure Files config share.** Neither
`parkhill-deploy.yml` nor `update-librechat-config.ps1` carries it, and it is not part of
any backup those cover. **If the database is rebuilt, re-run the script.** Use
`-Action Show` to confirm what is currently applied.

### 6. Official project per conversation (code, mostly new files)

Before the first message of every new chat, the composer asks which **official project**
it belongs to, or "No project (general)". The choice is stored in Mongo. The official
project is separate from upstream's Chat Projects (the **Projects** section of folders), but
choosing one also files the chat into a folder for it there. See **Project folders** below.

**Data.** Each conversation gets one document in the `parkhillconversationprojects`
collection:

```
{ conversationId, user, projectNumber, projectName, noProject, createdAt }
```

- The choice is recorded once, on the first message, and never overwritten.
- `projectName` is a snapshot taken from Fabric at that moment.
- A conversation with **no** document means the picker was off or bypassed. The rule is
  enforced in the UI only.

To report, join on `conversationId` with `$lookup` against `conversations`.

**Project folders.** When a user picks an official project, the conversation is filed into
that user's folder for it in the **Projects** section. The folder is an ordinary upstream chat
project:
- The first time a user picks a project, the folder is created as `"<number> · <name>"`.
  If Fabric can't give the name, it is just the number.
- After that, every chat for that project goes into the same folder.
- The link is kept in `parkhillprojectfolders`:

  ```
  { user, projectNumber, chatProjectId }
  ```

  It is unique per `(user, projectNumber)` and stored by id, so users can rename the folder.
- If a user deletes the folder, it is recreated on that project's next chat.
- A new chat started from a project's folder opens with the picker already set to that
  project. The client reads the link through `GET /api/parkhill/project-folders/:chatProjectId`.
- Picking an official project scopes the new-chat draft to its folder right away
  (`POST /api/parkhill/project-folders` with `{ projectNumber }` returns `{ chatProjectId }`,
  creating the folder if needed). The client then does what upstream's `ProjectLandingChip` does:
  it sets the draft's `chatProjectId` plus `?projectId`, and the composer shows upstream's folder
  chip. Because the draft already carries the folder, the sidebar lists the chat there from its
  first frame instead of under Chats. Send waits while the folder is resolved. If the lookup fails,
  the chat still sends and the server files it (it shows under Chats until a reload). The folder is
  therefore created at pick time, so an abandoned draft can leave an empty folder, which is reused
  the next time that project is picked.
- A folder the user made themselves is never overridden. A chat started there keeps its
  folder; only the official choice is recorded.
- A chat started in another official project's folder moves to the folder of the project
  chosen.
- "No project" never touches folders.

**Project list.** Comes live from the Fabric Lakehouse, the same table and filters as
`D:\GitHub\projects`:

- Table `DT_BRZ.project`, rows with `Status='A'` and parent level only.
- `WBS1` is the number and `Name` is the name, about 4,700 rows.
- The query uses `mssql` with an Entra token: managed identity in Azure, `az login` locally.
- The list is cached in memory for 15 min and loaded at startup.

| Env var | Value |
|---|---|
| `FABRIC_SQL_SERVER` | `<workspace-guid>.datawarehouse.fabric.microsoft.com` (**unset = feature off**) |
| `FABRIC_SQL_DATABASE` | `Vantagepoint_Datalakehouse` |
| `FABRIC_PROJECTS_TABLE` | optional, default `DT_BRZ.project` |
| `FABRIC_PROJECTS_CACHE_TTL_MS` | optional, default `900000` |
| `FABRIC_MANAGED_IDENTITY_CLIENT_ID` | **required in prod**: client ID of the user-assigned `id-librechat` (`89da2e49-6520-4aa4-8bfe-59251c98685f`); the app has no system identity |

The Container App's managed identity needs the **Viewer** role on the Fabric workspace. A
Fabric admin must also turn on "Service principals can use Fabric APIs". An `ESOCKET`
error means a permissions problem, not a network one.

**New files (no conflicts):**
- `packages/api/src/parkhill/` (Fabric source and cache, store, middleware, handler, tests)
- `api/server/routes/parkhill.js` (routes) and `api/server/services/Parkhill.js` (the shared service instances)
- `client/src/components/Parkhill/` (picker, Jotai state, query, tests)

**Upstream files touched (check these when merging):**

| File | Edit |
|---|---|
| `packages/api/src/index.ts` | `export * from './parkhill'` |
| `packages/api/package.json` + `package-lock.json` | `mssql`, `@types/mssql`. On a lock conflict, take upstream's lock and re-run `npm install`. |
| `api/server/index.js` | mounts `/api/parkhill` |
| `api/server/routes/agents/chat.js` | requires `{ parkhill }` from `~/server/services/Parkhill` (fork-only; builds the services without auth imports) and adds `router.use(parkhill.captureConversationProject)` just before `buildEndpointOption`. It must stay **before** it: the middleware removes the `parkhillProject` field from the body. Do not import it from `routes/parkhill.js`: that pulls `requireJwtAuth` and the config chain into upstream's route specs and breaks them. |
| `client/src/components/Chat/Input/ChatForm.tsx` | `useProjectGate(index === 0, isNewConversation, project?._id, setConversation)` after `isNewConversation`; `projectGate.blocked` in the `sendDisabled` of the `actionSlot` `useMemo` **and** in its dependency list; `<ProjectGate>` rendered first inside `ComposerFrame`'s `hints` slot (directly under the composer surface) |
| `client/src/hooks/Chat/services.ts` | Since v0.8.9, `ask()` lives in `@librechat/chat`: `useChatHelpers` calls `useTurns` with the raw `submissionByIndex` atom and `host.useTurnServices`, which is this file (`ChatHostContext.tsx`). Two Parkhill lines, so no `packages/chat` file is touched: `canSubmitProject(store, submitted)` inside `canSubmit` refuses a new chat's send while a choice is required, and `useProjectSubmission(store, index)` re-sets a published new-chat submission with `parkhillProject` on its `endpointOption`. The re-set runs synchronously inside the atom write, before the request is built. **Do not** put these hooks in `useChatFunctions.ts`: nothing in production imports it (v0.8.9-pk.1 shipped them there and the field was silently never sent). Guarded by `client/src/components/Parkhill/__tests__/submission.spec.tsx`, whose last block renders `useTurnServices` itself. |
| `client/src/locales/en/translation.json` | `com_parkhill_*` keys |

**How it works:**
1. The client sends `parkhillProject`, either a number or `'none'`, with the first message.
2. The server creates the conversation id inside the agents controller (`req.body.conversationId`).
3. The middleware validates the number against the cached list.
4. For a project number, the middleware finds or creates the folder and sets
   `req.body.chatProjectId` before calling `next()`. From there, upstream's own pipeline puts
   the new conversation in that folder: `buildEndpointOption`, then the agents controller,
   then `saveConvo`, which checks ownership and refreshes folder stats. The client then
   refreshes the Projects list on the final event.
5. It writes the record when the response finishes, and skips responses with status 4xx/5xx.

Things that **never** break chat:
- A failure to write the record is only logged.
- If the folder can't be created, that is only logged, and the chat is sent with no folder.
- The picker fails open when the endpoint can't be reached.
- When Fabric returns 503, the picker stays up and "No project" is still available.

### 7. Generated-image downloads (code, mostly new files)

The Tech Hub gallery (`parkhill-web-hub`) shows only AI-generated images that someone
**downloaded**, which is our signal for the best results. LibreChat records each
download in its own collection.

**Data.** There is one document per generated file in the `parkhillimagedownloads` collection:

```
{ file_id, user, filepath, downloadCount, firstDownloadedAt, lastDownloadedAt, createdAt, updatedAt }
```

- `file_id` is unique and joins to `files.file_id`. `user` is the owner's id, stored as a string.
- The first download creates the doc. Each later one increments `downloadCount` and bumps
  `lastDownloadedAt`.
- Only `files` with `context: 'image_generation'` that the downloading user **owns** are
  recorded. User uploads and code-output images are ignored.

**What counts as a download:** only the **Download button in the image lightbox**. That
button fetches the blob URL straight from the browser, so the client reports the download
with `POST /api/parkhill/image-downloads { filepath }`. The report is fire-and-forget and never
blocks the download. These are **not** captured:
- the browser's right-click "Save image as";
- viewers of shared links, who are not signed in.

**New files (no conflicts):**
- `packages/api/src/parkhill/downloads.ts` (store, handler, file lookup) and `downloads.spec.ts`
- `client/src/components/Parkhill/downloads.ts`, plus `__tests__/downloads.spec.ts` and
  `__tests__/ImageDownload.spec.tsx`

**Fork files touched:** `packages/api/src/parkhill/index.ts` and `api/server/services/Parkhill.js` (builds the downloads service) and `api/server/routes/parkhill.js`.
The route rides on the existing `/api/parkhill` mount, so `api/server/index.js` has no new edit.

**Upstream files touched (check these when merging):**

| File | Edit |
|---|---|
| `client/src/components/Chat/Messages/Content/Image.tsx` | Import `recordImageDownload` and call `recordImageDownload(imagePath)` as the first line of `downloadImage`. If upstream moves or renames the download function, put the call back in it. |

`client/src/components/Parkhill/__tests__/ImageDownload.spec.tsx` renders the real `Image`
and fails if a merge drops this line. **Do not delete it to make a merge go green.** It mocks
`DialogImage`, which v0.8.9 moved to `@librechat/chat/components`; if upstream moves it again,
update the mock, not the assertion.

### 8. Tech Hub MCP server (config only)

The `parkhill-tech-hub` entry in `librechat.yaml` gives chats read-only access to the Tech Hub's
Apps, Ideas and Learning data. The server lives in `parkhill-web-hub` (`backend/mcp/server.js`,
served by `backend/routes/mcp.js`), so **no LibreChat source is touched**; new tools there show up
in chat once the Hub backend is deployed.

**Learning tools.** `list_learning_sessions` (upcoming by default; also submitted and completed,
with search, sector, software and date filters) and `get_learning_session` (description, Teams
link, recording, counts) read the Learning page's training topics. They never write: a session
that has ended is reported as Completed without flipping it, and signing up happens through the
session's `registerUrl` on the Hub, not from chat. Attendee names and registrant ids are not
returned.

**Auth.** The entry uses `obo:`. LibreChat exchanges the signed-in user's Entra token for one
scoped to the Tech Hub API (`api://1cb8ec0f-.../access_as_user`). The Hub validates it like any
web hub request, and its `roles` claim carries the user's Tech Hub roles, so Hub admins also
see admin-only data (for example, Requested apps) in chat.

**One-time Entra setup:** on LibreChat's app registration, add API permission
*Tech Hub API -> access_as_user* (delegated) and grant admin consent. Without it every tool
call fails the token exchange.

### 9. Pirros MCP server (config + sidecar)

The `pirros` entry in `librechat.yaml` points at `http://localhost:8932/mcp`, the
`pirros-proxy` container in `ca-librechat` (source in `parkhill/pirros-proxy/`). **No LibreChat
source is touched.**

**Why a sidecar.** Pirros returns browser sign-ins only to its five listed AI clients, so
LibreChat's OAuth callback is rejected. A Pirros *API* credential can take a
`client_credentials` token instead, which LibreChat cannot request or renew itself. The proxy
holds that credential (Container App secrets `pirros-api-client-id` and
`pirros-api-client-secret`), keeps the token fresh and forwards MCP traffic with it.

**Shared access.** Every user gets the credential's full reach, and Pirros cannot tell users
apart. The image is built by hand (see the folder's README); the release workflow does not
rebuild it.

### 10. User guide on GitBook (docs only)

The end-user guide lives in `parkhill/user-guide/` and is published to GitBook with **Git Sync**
(space project directory: `parkhill/user-guide`). It covers agents (create, share, Marketplace),
the Projects picker and folders, MCP servers and skills. **No LibreChat source is touched.**

- Don't use the root `docs/` folder: upstream owns it (`docs/permissions`, `run_files.md`, …), so
  syncing GitBook there would mix our pages with theirs and invite merge conflicts.
- Git Sync works in both directions. Edits made in the GitBook editor are committed to `main` by the
  GitBook app, inside `parkhill/user-guide/` only. Pull before editing locally.
- When a customization changes what users see (a new MCP server, a picker change), update the
  matching page in the same commit.

### 11. Auto chats billed under the model LiteLLM picked

**Why.** Upstream tags token usage with the model LibreChat *requested*. For the Auto spec
(§2) that is always `auto`, which has no rate, so every Auto call was written to
`transactions` as `model: "auto"` at the default rate. Balances were wrong, and the Tech Hub's
AI Usage page could not tie Auto calls to a provider or model.

**How.**
1. `litellm.yaml` sets `complexity_router_config.return_raw_model_name: true` (LiteLLM ≥ v1.99;
   the sidecar is pinned to v1.106.6). The response's `model` is then the model that answered
   (`claude-sonnet-5-5`, `gpt-6.1-terra`, …) instead of `auto`, on streaming chunks too.
2. LangChain exposes that as `response_metadata.model_name`. `resolveRoutedModel()`
   (`packages/api/src/parkhill/routedModel.ts`) swaps it into the usage for router aliases
   only, so transactions, rates, balances and the per-call usage event all use the real
   model. Rates come from the built-in tables; no `tokenConfig` is needed.
3. `litellm.yaml` sets `general_settings.always_include_stream_usage: true`. LibreChat turns
   `streamUsage` off for custom endpoints (`packages/api/src/agents/run.ts`), so it never asks
   for usage, and LiteLLM strips usage from the stream unless asked. Without usage,
   `ModelEndHandler` returns before step 2 and `BaseClient` falls back to estimated tokens
   billed as `auto`.
4. Fail-open: no `model_name`, an echoed `auto`, or anything odd leaves the usage as before.
   Messages keep `model: "auto"`; only usage is re-tagged.

| Upstream touchpoint | Change |
|---|---|
| `api/server/controllers/agents/callbacks.js` | `resolveRoutedModel` added to the `@librechat/api` import, and one line after `contextualizeModelUsage(...)` in `ModelEndHandler.handle` |
| `packages/api/src/parkhill/index.ts` | `export * from './routedModel';` (fork-only file) |

The call is written `resolveRoutedModel?.(…) ?? taggedUsage` so upstream specs that mock
`@librechat/api` without it keep passing. The guard spec mocks `@librechat/api` too and must
pass through every real helper `ModelEndHandler.handle` uses before it reaches our line
(`getModelEndUsage`, `captureResponseAccountingUsage`, …). When upstream adds one, the handler
throws inside its own `try`, records nothing, and the spec fails with an empty
`collectedUsage`: add the helper to the mock. Guarded by
`api/server/controllers/agents/__tests__/parkhillRoutedModel.spec.js` (fails if the line is
dropped) and `packages/api/src/parkhill/routedModel.spec.ts`. On a merge conflict in
`callbacks.js`, **keep ours**: re-add the one line after `contextualizeModelUsage`.

**Config.** `PARKHILL_ROUTED_MODELS` (optional, comma list, default `auto`) names the router
aliases to re-tag. If a new router alias is added to `litellm.yaml`, add it here too and set
`return_raw_model_name: true` on it.

**History.** Auto rows written before this change stay `model: "auto"`.

### 12. Auto sends chats with files to claude-opus-5-5 (LiteLLM hook, config only)

**Why.** The complexity router (§2) ignores files, so it can pick an OpenAI tier for a prompt
that carries them, and OpenAI rejects requests with more than 50 MB of files. Claude accepts
requests up to 128 MB (base64 included).

**How.** `litellm_hooks.py` (repo root, fork-only) is a LiteLLM pre-call hook, registered by
`litellm_settings.callbacks` in `litellm.yaml`. Hooks run before the router. When a request for
`auto` has a document, PDF or image part (`file`, `input_file`, `image_url`, `input_image`,
`document`) in **any** message, the hook rewrites the model to `claude-opus-5-5`
and skips the router. LibreChat re-sends earlier files on every turn, so a chat stays on
claude-opus-5-5 once a file has been added. Text extracted from files (upload as text, file search)
arrives as plain text, so it does not trigger the rule. Any error in the hook leaves the request
to the router.

**Deploy.** LiteLLM loads the module from the config file's directory, so `litellm_hooks.py` must
be uploaded to the `config` share next to `litellm.yaml`. `parkhill-deploy.yml` and
`scripts/update-librechat-config.ps1` both upload it. The hook bypasses
the router, so it sets the router's "return raw model name" flag itself; the response then names
claude-opus-5-5, and §11 re-tags usage to it. Recheck that flag when bumping LiteLLM.

**Config.** `AUTO_FILE_MODEL` (optional env var on the `litellm` container, default `claude-opus-5-5`)
changes the target. It must name a `model_list` entry in `litellm.yaml`.

### 13. File Search (RAG) for large documents and folders (config only)

**What it is.** File Search indexes uploaded files into the `rag-api` sidecar, which stores
vectors in Postgres `pg-librechat-pk` (pgvector) with OpenAI `text-embedding-3-small`. The model
calls a `file_search` tool, gets the most relevant passages and cites them under **Sources**
(`interface.fileCitations: true`). It is enabled by upstream defaults: `RAG_API_URL` is set on
the `api` container, and `file_search` is in the default agent capabilities.

**How users use it.**
- In a chat: **+** → *Upload for File Search*, then pick files. To add a folder, open it in the
  picker and press Ctrl+A: up to 100 files and 750 MB per upload. There is no folder picker;
  it was left out so the client stays identical to upstream.
- For a document set many people reuse, create an **Agent**, turn on *File Search*, upload the
  files to it, save and share the agent. The files become its knowledge base.

**When to use something else.** File Search retrieves passages, so it is good for questions
across big or many documents but weak at "summarize this whole document". Use *Upload as Text*
for that, and *Run Code* for CSV or Excel. Legacy `.doc`, PowerPoint and scanned PDFs without a
text layer may not index.

**Limits (`librechat.yaml` `fileConfig`).** `fileLimit: 100` is set on `default`,
`agents` and `anthropic`. The last two are required: upstream ships built-in entries for them
(10 files, 512 MB) that win over `default`. `agents` covers agent chats and custom endpoints
such as LiteLLM "Auto", which fall back to it; `anthropic` covers Claude models picked directly.

**Large-file ceiling.** LibreChat embeds a file inside its upload request, and Container Apps
ingress ends a request after about 240 seconds. A file that cannot be extracted and embedded in
that time fails even though it is under 750 MB. Split very large documents.
<!-- TODO: record the measured largest PDF that indexes in time. -->

**Sidecar settings (Container App, not in git).** `rag-api` runs the lite image pinned by digest,
with 1.5 CPU / 3 GiB (it was OOM-killed at 1 GiB) and `EMBEDDING_BATCH_SIZE=500`,
`EMBEDDING_MAX_QUEUE_SIZE=3`, `PARALLEL_EXECUTION=2`. See `RELEASE.md`. Upgrade the image on
purpose: newer rag-api releases change how chunk ownership (`user_id`) is checked.

### 14. Encryption key rotation (code, new files)

**What it is.** `CREDS_KEY` and `CREDS_IV` encrypt saved secrets in MongoDB: MCP sign-in tokens,
plugin credentials, API keys on user-added MCP servers, and more. Upstream has no way to change
them. Swapping the values alone breaks every saved secret, and `v3` (AES-CTR) values decrypt
into garbage without an error. `rotateCredentialKeys` in
`packages/data-schemas/src/migrations/credsRotation.ts` re-encrypts each value from the old key
to the new one, keeping its format. It verifies every value before writing it, and it never logs
values. `config/rotate-creds.js` runs it.

**Runbook.**
1. Generate keys with `openssl rand -hex 32` (key) and `openssl rand -hex 16` (IV). Store them in
   the password manager.
2. Set `OLD_CREDS_KEY`, `OLD_CREDS_IV`, `NEW_CREDS_KEY` and `NEW_CREDS_IV` in the shell, never as
   arguments. Run `npm run build:data-schemas`, then `npm run rotate:creds:dry-run` (read-only).
   It must report 0 failures and 0 `unsupported`.
3. Stop the local app and deactivate the prod revision. Run `npm run rotate:creds`.
4. Set the `creds-key` and `creds-iv` Container App secrets to the new values. Reactivate and
   restart the revision, and update the local `.env`.
5. Check that startup logs no longer say "Legacy default value". Then test an Outlook MCP call.

A rerun is safe: the `librechatCredentialRotation` journal skips values that were already rotated.
Delete that collection when you are done. The run also deletes the short-lived
`openidrefreshflights` and `refreshtokenbridges` records.

### 15. OneDrive file bridge tools (code, mostly new files)

**What it is.** Two built-in agent tools that move files between a user's OneDrive or
SharePoint and the chat without passing the file through the conversation:

- **`onedrive_import`** ("OneDrive: Import File"): downloads a drive item and saves it as an
  ordinary chat file, attached to the reply. Images get their width and height recorded, so
  `image_edit_oai` and `gemini_image_gen` accept the returned `file_id` in `image_ids`. Run Code
  provisions files attached to earlier replies in the thread, so it should see the file from the
  next turn on (not yet checked end to end).
- **`onedrive_save`** ("OneDrive: Save File"): uploads a chat file (a generated image, an
  upload, a Run Code output or an imported file) to a folder. It is found by `file_id`, or by
  name among the conversation's files. Files over 4 MiB go up in 10 MiB chunks through an
  upload session. It never overwrites: Graph's `conflictBehavior=rename` adds a number instead.

The Microsoft 365 MCP server (`outlook-mcp`) still does the browsing: the model finds the
item, folder and drive ids with `list-folder-files` or `search-onedrive-files`, then calls
these tools. Its `download-bytes` and `upload-file-content` send base64 through the chat,
which is why a 4.7 MB render could not reach the image tool.

**How users get them.** Automatically: any agent or chat that uses the Microsoft 365 server
(`outlook-mcp`, whole server or any of its tools) gets both tools at run time, through
`withOneDriveTools` in `initializeAgent`. They can also be added by hand in the agent builder's
Tool Library (they are `agentsOnly`), which agents without Microsoft 365 need. Either way they
reuse the user's Microsoft 365 connection, the MCP OAuth token stored for `outlook-mcp`, with scope
`Files.ReadWrite` (own OneDrive and the SharePoint sites the user can open). There is no extra
sign-in. While `offline_access` stays out of that scope (see the `outlook-mcp` comment in
`librechat.yaml`), the token lasts about an hour; the tools then answer `not_connected` and the
model asks the user to reconnect.

**Settings (env, optional).**

| Variable | Default | Meaning |
|---|---|---|
| `PARKHILL_ONEDRIVE_MCP_SERVER` | `outlook-mcp` | MCP server whose stored sign-in the tools use |
| `PARKHILL_ONEDRIVE_MAX_MB` | `50` | Largest file either tool moves |
| `PARKHILL_ONEDRIVE_AUTO_ADD` | `true` | `false` stops adding the tools to Microsoft 365 agents automatically |

These are env vars rather than `librechat.yaml` fields so the fork adds nothing to upstream's
`configSchema`.

**Code.**

| File | Upstream? | What |
|---|---|---|
| `packages/api/src/parkhill/onedrive/definitions.ts` | new | Names, JSON schemas, descriptions, reply-attachment helper |
| `packages/api/src/parkhill/onedrive/graph.ts` | new | Microsoft Graph calls: item, download, simple and chunked upload |
| `packages/api/src/parkhill/onedrive/tools.ts` | new | The two tools, token lookup, env config |
| `packages/api/src/parkhill/onedrive/onedrive.spec.ts` | new | Unit tests + registry guard |
| `api/server/services/ParkhillOneDrive.js` | new | Hands the tools the app's storage and DB methods |
| `api/server/controllers/agents/__tests__/parkhillOneDrive.spec.js` | new | Guard for the upstream hooks below |
| `api/app/clients/tools/manifest.json` | **edited** | Two entries, before `calculator` |
| `packages/api/src/tools/registry/definitions.ts` | **edited** | One import, two entries at the end of `toolDefinitions` |
| `api/app/clients/tools/util/handleTools.js` | **edited** | One `require`, two lines at the top of `customConstructors` |
| `packages/api/src/agents/initialize.ts` | **edited** | One import, one line after the MCP tool-key heal in `initializeAgent`: `agent.tools = withOneDriveTools(agent.tools);` |
| `api/server/services/start/tools.js` | **edited** | `getOneDriveCatalogTools` in the `@librechat/api` import, one `tools.push` after the GitHub Compare one: the Tool Library lists only tools in this startup catalog |
| `api/server/controllers/agents/callbacks.js` | **edited** | `getOneDriveAttachment` in the `@librechat/api` import, one block in `createToolEndCallback` before the `output.artifact.content` image branch |

The imported file is stored through upstream's `uploadImageBuffer(..., resize: false)` with
context `message_attachment`. That function accepts any buffer when `resize` is off, and it
applies the normal file strategy, retention expiry and cleanup. Graph download and upload-session
links are pre-authenticated, so the code calls them without the bearer token, and neither links
nor tokens appear in logs or in what the model is told.

**Merge conflicts with upstream: what to do.**

- **`manifest.json` / `definitions.ts` / `handleTools.js`.** These are lists upstream edits
  often, so expect occasional conflicts in the lines around ours. Keep both sides: upstream's
  new entries and our two. If upstream renames `customConstructors`, `toolDefinitions` or the
  manifest format, move our entries to the new place. The guard specs say what is missing.
- **`agents/initialize.ts`.** Upstream rewrites `initializeAgent` often. Keep our line after the
  point where `agent.tools` is final (after the MCP key heal) and before tools are loaded
  (`callLoadTools`). If it is lost, Microsoft 365 agents silently stop getting the tools; the
  guard in `onedrive.spec.ts` fails.
- **`start/tools.js`.** If the OneDrive tools vanish from the agent builder's Tool Library
  but old agents still run them, this line was lost. Put it back next to upstream's other
  catalog entries (`getGitHubCompareCatalogTools`).
- **`callbacks.js`.** If upstream restructures `createToolEndCallback`, put our block back
  where tool artifacts are turned into attachments, before image handling. It needs `output`,
  `metadata`, `res`, `streamId`, `jobCreatedAt`, `writeAttachment` and `artifactPromises`.
  The call is optional-chained (`getOneDriveAttachment?.(...)`) so upstream specs that mock
  `@librechat/api` without it keep passing.
- **A type error in `packages/api/src/parkhill/onedrive`** after a merge means an upstream helper we
  call changed: `MCPTokenStorage.getTokens`, `resolveDownloadPath`, `uploadImageBuffer`, a
  strategy's `getDownloadStream`, or `getFiles`/`getMessages`/`findToken`. Adapt our call; do
  not patch upstream.
- **If upstream ships its own OneDrive import/export**, compare it, switch the agents to it and
  delete this section's files and edits.

**Guards.** `packages/api` → `src/parkhill/onedrive` (registry entries, `initializeAgent` line), `api` →
`parkhillOneDrive.spec.js` (manifest entries, `handleTools` constructors, callback hook) and
`services/start/__tests__/parkhillOneDriveCatalog.spec.js` (startup catalog and Tool Library listing).

### 16. Parkhill Docs MCP server (config + stdio script)

The `parkhill-docs` entry in `librechat.yaml` runs `node parkhill/docs-mcp/main.mjs`, our own
stdio server for docs.parkhill.com (GitBook site `Parkhill Docs`). **No LibreChat source is
touched.** The image already contains the script (`COPY . .`) and its only dependencies,
`@modelcontextprotocol/sdk` and `zod`, which `api` ships.

**Why not a package.** `gitbook-mcp` searches one space per call and needs a default space, so
models stalled on "No space ID provided". The org has ~100 spaces and the site publishes 41.
Our server searches the whole organization in one call and keeps only the site's spaces, read
fresh from the site structure every 10 minutes. The site's own `/~gitbook/mcp` is behind
visitor auth, so LibreChat cannot use it.

**Shared token.** `GITBOOK_API_TOKEN` (read-only personal token) can read every space in the
organization; the server refuses any space or link that is not on the site. Env:
`GITBOOK_API_TOKEN` (secret), `GITBOOK_ORGANIZATION_ID`, `GITBOOK_SITE_ID` (`site_6HNHM`). Tests:
`node --test parkhill/docs-mcp/docs.test.mjs`.

---

## Things we must NOT do

- ❌ Do **not** delete upstream-maintained files (`.env.example`,
  `librechat.example.yaml`, `docker-compose.override.yml.example`). Deleting them
  causes delete/modify merge conflicts on every update and throws away reference
  templates. Keep them as-is.
- ❌ Do **not** edit tracked source files (`.tsx`, `.ts`, `.html`) for branding/text
  when a `librechat.yaml` or env setting can do it instead. (`client/index.html`'s head
  is the documented exception in §1.)
- ❌ Do **not** commit `.env` or `docker-compose.override.yml`.
- ✅ Do commit `librechat.yaml` — the deploy workflow uploads it from the checkout, so
  an uncommitted change to it silently never ships. It is `.gitignore`d but tracked.

---

## Updating from upstream

Run `scripts/update-from-upstream.ps1` (or follow the steps below) on a regular
cadence — ideally per upstream release. **Read the upstream changelog first** for
breaking config/schema changes.

```powershell
git fetch upstream
git checkout main
git merge upstream/main      # branding assets + the §4 client files can conflict → keep ours
git push origin main
```

To take a specific release rather than whatever `upstream/main` holds, merge its tag on a
branch: `./scripts/update-from-upstream.ps1 -Ref v0.8.9` (that is how v0.8.9 came in, on
`merge/v0.8.9`). After a merge:

- Validate `librechat.yaml` against the new schema and bump its `version:` to upstream's
  `CONFIG_VERSION` (`packages/data-provider/src/config.ts`).
- Run the guard specs: `client` → `src/components/Parkhill` and `Error.spec`;
  `packages/api` → `src/parkhill`; `api` → `parkhillRoutedModel`, `parkhillOneDrive` and `parkhillOneDriveCatalog`.
- If `manifest.json`, `tools/registry/definitions.ts`, `handleTools.js`, `start/tools.js`,
  `agents/initialize.ts` or `callbacks.js` conflicted, follow §15's "Merge conflicts with upstream" before resolving.
- Read upstream's `UPGRADING.md` diff for migrations to run after deploy.

**Windows-only test gotcha.** If client specs fail en masse with
`Cannot read properties of null (reading 'useContext')`, two copies of React are loading: the
`node_modules/@librechat/chat` workspace link resolves through `d:\…` while Jest's `rootDir`
is `D:\…`. It is a local path-casing problem, not a merge problem; CI on Linux is unaffected.
The same split hits a local `node api/server/index.js` started from a `d:\` working directory:
mongoose loads twice and v0.8.9 logs `[agent-triggers] … Checkpoint database is unavailable`.
Start it from `D:\` and the error is gone. For Jest, the verified workaround is a throwaway config that spreads `client/jest.config.cjs`, sets
`rootDir` to the `D:/…/client` path and adds
`'^@librechat/chat/(.*)$': '<rootDir>/../packages/chat/dist/$1.cjs'` to `moduleNameMapper`.

### v0.8.9 notes
- `ask()` and the composer moved into upstream's `packages/chat`. The §6 hooks live in
  `client/src/hooks/Chat/services.ts`, the host's turn services. On a merge, check that
  `useChatHelpers` still takes its services from `host.useTurnServices` and its setter from
  `submissionByIndex`. If either moves, move the hooks with it; `submission.spec.tsx` fails when
  they're detached.
- After deploying, run `npm run migrate:search-tokens:dry-run`, then `npm run migrate:search-tokens`
  against production (people-picker search; online and idempotent).
- The DALL-E 3 tool was retired upstream; `DALLE_*` env vars are no longer read.

If a conflict appears on a branding asset, keep ours:
```powershell
git checkout --ours client/public/assets/logo.svg
git add client/public/assets/logo.svg
```