# IMPLEMENTATION PLAN: WP-15 · M23-B Settings: Extensions, Scopes and Permissions screens

Date: 2026-12-29  
Status: **DONE (implemented & verified on `wp-15-settings-screens`)**  
Branch (once approved): `wp-15-settings-screens`  
Follows: `DOCS/ATHANG_MASTER_PLAN.md` (§2.4, WP-15, M23-B, F-06, F-27, F-46) and `SKILLS FOR CODING/ANDREJ`

---

## A. Goal and Scope

**Included (`M23-B`):**
1. **Extensions screen (`ExtensionsPanel.tsx`):**
   - Plugins list, grant-based folder install flow (`window.athangaShell.pickFolder()` → `plugins.inspect` → explicit preview → `plugins.install` with exact shown `contentHash`, or `plugins.discardStaging`), error/unsupported-parts/warnings display, and **Remove** confirmation naming exact skills, commands, and bundled MCP servers that will stop working.
   - MCP servers list, manual add form (stdio or remote), **one plain status line** covering all 3 gates (`approved?`, `switched on in scopes?`, `running?`), expandable **Approve** details showing exact command/args/cwd or masked URL + secret names + fingerprint, **Start / Stop**, capped plain-text `lastError` / `stderrTail`, and **Remove** confirmation naming exact cached tools that will stop working.
2. **Scopes screen (`ScopesPanel.tsx`):**
   - Mode selector (`chat` / `ide` / `agent`) + Project selector populated by read-only `projects.list` (showing `trusted` / `untrusted` badge; states plainly that project trust management arrives in **`WP-28`**).
   - Collapsible grouped matrix (**Plugins**, **MCP servers** with **tools nested under their server**, **Built-in tools**), search box, Expand/Collapse all.
   - Confirmed columns (Q1): **Item | Global | Mode | Project | Result (why)** — drop-downs (`Inherit`, `On`, `Off`, plus `Block` at Global); Result column displays `scopes.resolve`'s exact `reason` string.
   - Untrusted project guard: trying to turn a runnable item `On` in an untrusted project hits Core's refusal and displays it inline.
3. **Permissions & Audit log enhancements (`PermissionsPanel.tsx`):**
   - Keep existing `allowEverything` toggles, saved rules (add confirmation naming the rule before delete), and fake-tool tester.
   - **Audit log:** loads latest **200** entries from Core with **"Load more"** pagination and **Core-side filtering** (`decision` + search `query`).
4. **Global Approvals reachability:** keep existing `ApprovalBanner.tsx` visible from every screen and show a plain pending count indicator on the nav (e.g. `Approvals (N)`).
5. **Minimal surgical Core additions:**
   - Read-only **`projects.list`** RPC (returning `{ id, name, path, trust }`; documented in `DECISIONS.md` that **M22 / `WP-28` will extend it**).
   - Optional `parentServerId` & `parentPluginId` on `scopes.resolve` returned tool entries so the Scopes matrix nests tools under their parent server.
   - Core-side pagination (`limit` default 200, `offset`, `hasMore`) and filtering (`decision`, `query`) on `permissions.listAudit`.
   - Tiny seed script **`packages/core/scripts/seed-demo-project.mjs`** so you can insert a trusted + untrusted test project row into `athanga.db` today (before `WP-28` brings full project creation UI).
6. **Live stream updates without full-table refetch:** resubscribe to `system`, `approvals`, `mcp`, and `plugins` on Core `onReady` (including after Core restart); patch single server/plugin rows in place on incoming events.
7. **Plain empty/error states, plain-text clamping, URL masking, tests, and real Electron smoke verification.**

**Explicitly NOT included (deferred):**
- Creating/editing/deleting/trusting projects from the UI → **`WP-28` (`M22` Workspace and transfer)**.
- `Agent` and `Thread` columns in the Scopes matrix → **`WP-18`** (when agents arrive).
- Marketplace / git URL plugin installs, hooks, subagents → **`WP-29` (`M10-B`)**.
- Usage / General settings screens → **`WP-30` (`M23-C`)**.
- New npm packages or Zustand (`CR-007`: plain React state/hooks).

---

## B. Decisions Made (all 12 Gate 1 conditions + Q1/Q2)

| # | Decision | Detail |
|---|---|---|
| 1 | **Test project row before `WP-28`** | Ship `packages/core/scripts/seed-demo-project.mjs` (uses built-in `node:sqlite`) which inserts one `trusted` project (`demo-trusted`) and one `untrusted` project (`demo-untrusted`) into a given `athanga.db` path (defaulting to Electron's appData path printed clearly), so Scopes can be tried for real right now. |
| 2 | **Marking a project trusted from UI** | **NO in WP-15.** The Scopes screen shows each project's `trusted` / `untrusted` badge and states plainly: *"Project trust management arrives with WP-28 (Projects)."* Core (`scopes.setRule`) already refuses enabling runnable items in untrusted projects. |
| 3 | **`projects.list` read-only** | Add `ProjectsLookupRepo.list()` and a minimal read-only `ProjectsReadService` registering `projects.list` (owner `M22`). Add a note in `DECISIONS.md` that M22 (`WP-28`) will extend `projects.*`. |
| 4 | **One plain status line per MCP server** | Rendered from a pure helper `formatMcpStatusLine({ approved, scopeEnabled, scopeReason, state })`, e.g.: `Approved: yes \| Scope: On \| Running: yes (ready)` or `Approved: no \| Scope: Off \| Running: no (unapproved)`. |
| 5 | **Approve / Install button safety** | `plugins.install` sends the exact `preview.contentHash` shown; `mcp.approve` sends the exact `server.fingerprint` shown. Both buttons are **disabled** until the details panel is open/visible (`detailsVisible === true`). If a folder or server config changed, Core's refusal error is shown inline verbatim (never auto-retried or auto-approved). |
| 6 | **Mask remote URL query string & secret names only** | Pure helper `maskRemoteUrl(rawUrl)`: keeps scheme/host/path, replaces every query parameter value with `***` (e.g. `?token=abc&v=2` → `?token=***&v=***`), strips userinfo (`user:pass@`), and safely hides anything after `?` if URL parsing fails. Env/header secret references display variable **names only** (never values). |
| 7 | **Plain text with length caps** | Pure helper `clampPlainText(str, max)`: names ≤ **80**, descriptions/tool descriptions ≤ **240**, error messages ≤ **400**, `stderrTail` ≤ **2,000** chars (`… [truncated]`). Rendered strictly as React text nodes — **zero** `dangerouslySetInnerHTML` and zero Markdown/HTML parsing of outside text. |
| 8 | **Scopes matrix grouping & tools under server** | Add `parentServerId` & `parentPluginId` to `scopes.resolve` output items. Matrix has 3 collapsible groups: **Plugins**, **MCP servers** (with each server's tools indented directly underneath it, plus a small `(from plugin: X)` tag on bundled servers), and **Built-in tools**. Search box filters rows (keeping parent server visible if a child tool matches). Confirmed columns (Q1): **Item \| Global \| Mode \| Project \| Result (why)**. |
| 9 | **Audit log pagination & Core filtering** | `permissions.listAudit` accepts `{ limit = 200 (1..200), offset = 0, decision?, query? }` and returns `{ entries, hasMore, nextOffset }`. Filtering runs inside SQLite (`WHERE decision = ?` and parameterized `LIKE` over `tool_name`, `target`, `reason`). UI loads latest 200 and shows **"Load more"** when `hasMore` is `true`. |
| 10 | **Stream resubscribe & in-place patching** | `App.tsx` resubscribes to `system`, `approvals`, `mcp`, and `plugins` on every `onReady` (both initial start and Core restart). Incoming `mcp` `state` events and `plugins` `installed`/`updated`/`removed` events update **only the affected single entry** in state (never refetching full tables on every event). |
| 11 | **Plain empty & error states** | Every section (Plugins, MCP servers, Scopes, Rules, Audit log, Pending approvals) renders a plain-text empty message and an inline error banner with **Retry** if an RPC call fails. |
| 12 | **No new dependencies** | Pure React 19 + existing monochrome CSS + `react-dom/server` (`renderToStaticMarkup`, already used in `safe-markdown.test.ts`). |

---

## C. Files

**To update (docs):**
- `DECISIONS.md` — add WP-15 note that `projects.list` is read-only and M22 (`WP-28`) will extend `projects.*`.
- `PROGRESS.md` — track WP-15 progress & close.

**To modify (minimal surgical Core edits):**
- `packages/core/src/db/repositories.ts` — add `list()` on `ProjectsLookupRepo` returning `{ id, name, path, trust }[]` sorted by `name`.
- `packages/core/src/services/projects-read.ts` *(new tiny file)* — read-only `ProjectsReadService` registering `projects.list` (owner `M22`).
- `packages/core/src/scopes/types.ts`, `packages/core/src/scopes/resolver.ts`, `packages/core/src/services/scopes.ts` — include optional `parentServerId` & `parentPluginId` on `ResolvedToolScope` and `scopesResolveMethod` result schema.
- `packages/core/src/permissions/repositories.ts` & `packages/core/src/services/permissions.ts` — add `offset`, `decision`, `query`, `hasMore`, `nextOffset` (default `limit: 200`, max `200`) to `AuditLogRepo.listRecent` and `permissions.listAudit`.
- `packages/core/src/host.ts` — register `ProjectsReadService` and pass `projectsLookupRepo`.
- `packages/core/src/index.ts` — export `ProjectsReadService`.

**To create (UI + helpers + seed script):**
- `apps/desktop/src/renderer/src/settings-utils.ts` — pure tested helpers: `maskRemoteUrl`, `clampPlainText`, `formatMcpStatusLine`, `formatPluginRemovalMessage`, `formatMcpRemovalMessage`, `extractEnvKeyNames`, `patchMcpServerEvent`, `patchPluginEvent`, `buildScopeGroups`.
- `apps/desktop/src/renderer/src/components/ExtensionsPanel.tsx` — Plugins + MCP servers UI.
- `apps/desktop/src/renderer/src/components/ScopesPanel.tsx` — collapsible grouped Scopes matrix UI.
- `packages/core/scripts/seed-demo-project.mjs` — CLI helper inserting `demo-trusted` and `demo-untrusted` project rows into `athanga.db`.

**To modify (UI shell & Permissions):**
- `apps/desktop/src/renderer/src/components/PermissionsPanel.tsx` — remove confirmation naming rule details; Core-side `decision` + `query` filter controls; `"Load more"` pagination (`hasMore`).
- `apps/desktop/src/renderer/src/App.tsx` — add `Extensions` and `Scopes` Settings tabs, `Approvals (N)` indicator, resubscribe to `system`/`approvals`/`mcp`/`plugins` on every `onReady`, in-place single-row patching for `mcp` and `plugins` events, `projects.list` load.
- `apps/desktop/src/renderer/src/styles.css` — minimal plain black-and-white styles for matrix table, collapsible group headers, status lines, and preview/approval boxes.

**To create / update (tests & smoke):**
- `packages/core/test/wp15-core.test.ts` — tests for read-only `projects.list`, `scopes.resolve` parent metadata, and `permissions.listAudit` Core filtering + pagination (`limit: 200`, `hasMore`, `offset`, `decision`, `query`).
- `apps/desktop/test/settings-utils.test.ts` — tests all pure UI helpers (URL query masking, secret names only, plain-text clamping, status line formatting, removal confirmation exact item names, in-place event patching, grouped matrix nesting tools under server).
- `apps/desktop/test/wp15-panels.test.tsx` — `renderToStaticMarkup` tests verifying: `Result` matches `scopes.resolve` verbatim, untrusted project warning/note, no HTML rendering of `<img onerror=...>` outside text, approve/install disabled until details visible, no URL token or saved key in rendered DOM, plain empty/error states.
- `apps/desktop/src/main/index.ts` *(verify smoke path)* — extend existing Electron smoke check so it verifies `Extensions`, `Scopes`, and `Permissions` tabs render cleanly without errors!

---

## D. Task List (build order)

1. **Task 1 — Core read-only `projects.list`, `scopes.resolve` parent IDs, and `audit_log` pagination/filter** *(medium)*
   - Edit `db/repositories.ts`, create `services/projects-read.ts`, update `scopes/types.ts`, `scopes/resolver.ts`, `services/scopes.ts`, `permissions/repositories.ts`, `services/permissions.ts`, `host.ts`, `index.ts`; update `DECISIONS.md`.
   - Test: `packages/core/test/wp15-core.test.ts` + `packages/core/test/scopes.test.ts` + `packages/core/test/permissions.test.ts`.
2. **Task 2 — Pure UI helpers (`settings-utils.ts`)** *(small)*
   - Implement `maskRemoteUrl`, `clampPlainText`, `formatMcpStatusLine`, `formatPluginRemovalMessage`, `formatMcpRemovalMessage`, `extractEnvKeyNames`, `patchMcpServerEvent`, `patchPluginEvent`, `buildScopeGroups`.
   - Test: `apps/desktop/test/settings-utils.test.ts`.
3. **Task 3 — `ExtensionsPanel.tsx`** *(medium)*
   - Plugins install (folder picker → preview → exact `contentHash` install / discard), remove confirmation naming exact parts, error/unsupported list.
   - MCP servers add form, single plain status line, expandable approval box with masked URL + secret names + exact `fingerprint`, Start/Stop, capped plain-text `stderrTail`, remove confirmation naming exact tools.
4. **Task 4 — `ScopesPanel.tsx`** *(medium)*
   - Mode & Project selectors (`untrusted` badge + WP-28 notice), search box, collapsible groups (**Plugins**, **MCP servers** with nested tools, **Built-in tools**), **Global | Mode | Project | Result** columns, immediate `scopes.setRule`/`removeRule`, Core refusal shown inline.
5. **Task 5 — `PermissionsPanel.tsx` audit pagination/filter & `App.tsx` wiring** *(medium)*
   - Add Core-side audit filter (`decision`, `query`), `"Load more"` pagination (default 200), rule delete confirmation.
   - Wire `Extensions` and `Scopes` tabs, `Approvals (N)` indicator, stream resubscribe on `onReady`, in-place single-row patching for `mcp` & `plugins` events, minimal monochrome CSS in `styles.css`.
6. **Task 6 — Seed script, UI tests, real Electron smoke check & close** *(medium)*
   - Create `packages/core/scripts/seed-demo-project.mjs`.
   - Create `apps/desktop/test/wp15-panels.test.tsx`.
   - Verify Electron smoke test switches across `Extensions`, `Scopes`, and `Permissions` tabs and reports `{"ok":true,"failures":[]}`.
   - Run Prettier, `pnpm typecheck`, `pnpm lint`, `pnpm build`, full Vitest suite (`--maxWorkers=4`), Electron smoke test.
   - Update `PROGRESS.md`, commit, tag `wp-15-done`, present §2.6 Completion Report.

---

## E. Interfaces

### New RPC
- `projects.list({})` → `{ projects: Array<{ id: string; name: string; path: string; trust: 'untrusted' | 'trusted' }> }` *(read-only; M22 / `WP-28` will extend)*.

### Updated RPCs
- `scopes.resolve(...)` → tool items now optionally include `parentServerId?: string` and `parentPluginId?: string` (matching `Tool` definitions).
- `permissions.listAudit({ limit?: number /* default 200, max 200 */, offset?: number, decision?: 'allow' | 'ask' | 'deny', query?: string })` → `{ entries: AuditLogRecord[], hasMore: boolean, nextOffset: number | null }`.

---

## F. Tests

1. `Result` text in `ScopesPanel` matches `scopes.resolve`'s `reason` verbatim.
2. Untrusted project cannot be switched `On` for runnable items (Core refuses with `PERMISSION_DENIED`; badge + WP-28 notice displayed).
3. Changed plugin folder between inspect and install shows Core's refusal (never installs).
4. Removal confirmation names the exact items that will stop working (plugin skills, commands, bundled MCP servers; MCP server cached tools).
5. No HTML rendering of outside text (`<img src=x onerror=alert(1)>` in plugin name, description, stderr, tool description renders escaped).
6. Approve/Install sends the exact shown `fingerprint` / `contentHash` and is disabled until details are visible.
7. No remote URL query token (`?token=secret`) and no saved key value appears in the DOM; secret references show variable name only.
8. Real Electron smoke test passes (`{"ok":true,"failures":[]}`) including loading `Extensions`, `Scopes`, and `Permissions` tabs.
9. Core tests: read-only `projects.list`, `scopes.resolve` parent IDs, and `permissions.listAudit` default 200 + `hasMore` + `offset` + `decision` + `query`.
10. Event patching unit tests: `mcp` and `plugins` events patch single rows without full-table replacement.

---

## G. Security Checks (§3.2)

- Grant-only plugin inspection (`window.athangaShell.pickFolder()` → `plugins.inspect`).
- Exact `contentHash` / `fingerprint` approval required; buttons disabled until details visible.
- Remote URL query params masked before display; secret references by name only; zero saved keys in DOM.
- All outside text rendered as escaped plain text with strict length caps.
- Untrusted project protection enforced in Core (`scopes.setRule`) and surfaced honestly in UI (no ad-hoc trust button before `WP-28`).
- Parameterized SQL filtering in `AuditLogRepo` (zero string interpolation).

---

## H. Definition of Done

- [ ] Extensions, Scopes, and Permissions screens work end to end; changes apply without restart.
- [ ] No path exists to turn on runnable items in an untrusted project without approval.
- [ ] Global Approvals list reachable from every screen with pending count.
- [ ] All 12 Gate 1 conditions implemented and verified by tests.
- [ ] Prettier, `typecheck`, `lint`, `build`, full Vitest suite, and real Electron smoke test pass.

---

## I. How You Can Try It (Windows PowerShell)

```powershell
# 1. Seed a trusted + untrusted demo project row (before WP-28)
node packages/core/scripts/seed-demo-project.mjs "$env:APPDATA\@athanga\desktop\athanga.db"

# 2. Launch the app
pnpm --filter @athanga/desktop dev
# -> Open Settings -> Extensions -> "Install plugin from folder..." -> select packages/core/test/fixtures/plugins/sample-plugin
# -> Review preview -> Install
# -> Open Settings -> Scopes -> pick "Demo Trusted Project" -> set sample-plugin to On -> check Result column
# -> Pick "Demo Untrusted Project" -> try setting sample-plugin to On -> confirm Core refuses

# 3. Run tests & smoke check
pnpm exec vitest run packages/core/test/wp15-core.test.ts apps/desktop/test/settings-utils.test.ts apps/desktop/test/wp15-panels.test.tsx
pnpm --filter @athanga/desktop smoke
```

---

## J. Risks and Open Points

1. **Exact Electron `userData` path on Windows:** `seed-demo-project.mjs` will accept the DB path as an explicit CLI arg (and print a clear hint showing Electron's default `%APPDATA%\@athanga\desktop\athanga.db` or `athanga.db`).
2. **Existing `permissions.test.ts` callers of `listAudit`:** adding `hasMore` and `nextOffset` alongside `entries` is strictly additive, so existing tests reading `res.entries` stay compatible (just check any `toStrictEqual` or strict schema assertions in Task 1).
3. **`ScopesPanel` row rendering when Core has no MCP servers yet:** shows a clean plain empty row inside the MCP servers group (`"No MCP servers added yet."`).

---

## K. Request

**Do you approve this plan (`WP-15 · M23-B Settings: Extensions, Scopes and Permissions screens`), or what do you want changed?**
