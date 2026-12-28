# IMPLEMENTATION PLAN: WP-12 · M11 Scope resolver

Status: **Awaiting Gate 2 approval**
Branch: `wp-12-scope-resolver` (to be created from `main` at `ec6d7d8`)
Date: 2026-12-28

---

## A. GOAL AND SCOPE

**Goal:** Build the single `ScopeResolver` (`M11`) deciding which tools, MCP servers, and plugins are active for any `(mode, projectId, agentId, threadId)` combination—with a plain deciding-level `reason` for every item—and wire it live into `ToolRegistry` (replacing WP-11's stub).

**Included:**
- Migration 4 adding the `scope_rules` table in `athanga.db`.
- `ScopeResolver` implementing:
  - Levels (least → most specific): `global` → `mode` (`chat` | `ide` | `agent`) → `project` (`.athanga/config.json` < DB `scope_rules`) → `agent` → `thread` (chat).
  - Same-level target specificity: `plugin` < `server` < `tool` (**tool wins**).
  - Global **`block`** always wins over every lower level, tool override, and agent list.
  - Defaults: built-in tools (`read`, `write`, `execute`, `network`) **On** at scope level (still gated by `M12` when run); MCP servers and plugins (and their tools) **Off** by default.
  - Agent `tools` allow-list only **narrows** (F-22).
  - Rules for items that no longer exist are ignored cleanly.
- Cached `.athanga/config.json` loader:
  - Keyed by `projectId` (never accepts raw paths from the renderer).
  - Verified with `resolveInsideRoot(project.path, '.athanga/config.json')`.
  - Validated strictly with `projectConfigV1Schema` (rejects API keys, `trust`, `permissions`, unknown fields).
  - Size-capped at **64 KB**; oversized or malformed JSON is ignored with a plain warning.
  - Automatically invalidated via `FileWatcherService` (F-29) when `.athanga/config.json` changes.
  - **Untrusted project safety (F-37):** file entries can only narrow (`off`), never turn `on` runnable items (`write`, `execute`, `network`, `mcp`, `plugin`).
- `ScopesService` (`scopes.*`, owner `M11`): `scopes.resolve`, `scopes.listRules`, `scopes.setRule`, `scopes.removeRule`, `scopes.loadProjectConfig`.
- `ToolContext` updated with `mode`, `agentId`, `threadId`, `agentAllowedTools`; `Tool` supports optional `parentServerId` / `parentPluginId`.
- Live wiring into `ToolRegistry` via `setScopeChecker()` — resolved snapshot fixed per model call, and `ToolRegistry.invoke()` re-checks before running every tool.
- **No AI tool** exists for changing scopes.
- Comprehensive tests (`packages/core/test/scopes.test.ts`).

**Explicitly NOT included:**
- Scopes UI table screen (arrives with Extensions/Settings polish in `WP-30`).
- `projects.*` RPC namespace (owned by `M22` in `WP-22`; WP-12 only adds a small internal `ProjectsLookupRepo.setTrust` helper for tests/internal checks).
- Real MCP/plugin registration (`WP-13`, `WP-14`).
- Any new npm dependencies.

---

## B. DECISIONS MADE (All 10 Gate 1 conditions)

1. **Project rules storage & precedence:** User rules in `athanga.db` (`scope_rules`, `level = 'project'`) **beat** repository defaults in `.athanga/config.json`.
2. **`scopes.loadProjectConfig` input:** Takes `{ projectId }` only—never a raw path from the screen. Resolves `project.path` from `projects` table and checks `resolveInsideRoot(project.path, '.athanga/config.json')`.
3. **Enabling runnable items in untrusted projects:** `scopes.setRule` refuses turning `on` any runnable item (`write`, `execute`, `network`, `mcp`, `plugin`, or any server/plugin) at `project` level while `project.trust !== 'trusted'`, returning `PERMISSION_DENIED` (`"Trust this project before enabling runnable items."`). UI asks for plain confirmation before trusting a project (M22 UI arrives in WP-22).
4. **Defaults:** Built-in tools (`read`, `write`, `execute`, `network`) default to **On** at scope level (`M12` still asks before writes/commands/network). MCP servers & plugins (and their tools) default to **Off**.
5. **Precedence:** Same level: `plugin` < `server` < `tool` (tool wins). Lowest level: `agent` < `thread` (thread/chat beats agent). Global **`block`** overrides everything.
6. **`ToolContext` fields:** Add `mode?: 'chat' | 'ide' | 'agent'`, `agentId?: string | null`, `threadId?: string | null`, `agentAllowedTools?: readonly string[] | null` in `packages/core/src/tools/types.ts`, and optional `parentServerId?: string`, `parentPluginId?: string` on `Tool`.
7. **Evaluation timing:** `scopes.resolve(...)` produces a fixed snapshot for one model call; `ToolRegistry.invoke()` re-checks live right before executing each tool.
8. **Config caching & validation:** Cache `.athanga/config.json` per project; invalidate automatically through `FileWatcherService`. Reject files `> 64 KB`, invalid JSON, or forbidden/unknown fields with a plain warning (ignore safely).
9. **Stale rules:** `scopes.resolve()` iterates only over currently registered/provided items; rules referencing removed tools/servers/plugins are ignored without error.
10. **Dependencies:** Zero new npm packages.

---

## C. FILES

### Modified
| File | Purpose |
|---|---|
| `packages/core/src/db/migrations.ts` | Add Migration 4 (`scope_rules`). |
| `packages/core/src/db/repositories.ts` | Add `ProjectsLookupRepo.setTrust()` internal helper (used in tests/untrusted-project checks). |
| `packages/core/src/tools/types.ts` | Add `mode`, `agentId`, `threadId`, `agentAllowedTools` to `ToolContext`; `parentServerId`/`parentPluginId` to `Tool`. |
| `packages/core/src/host.ts` | Instantiate `ScopeResolver` + `ScopesService` (`scopes.*`), wire `toolRegistry.setScopeChecker(...)`. |
| `packages/core/src/index.ts` | Export `./scopes/index.js` and `./services/scopes.js`. |
| `packages/core/test/db.test.ts` | Update schema version expectation (`3 → 4`) and include `scope_rules`. |
| `DOCS/table-register.md` | Note Migration 4 `scope_rules`. |
| `PROGRESS.md` | Track task progress and close WP-12. |

### Created
| File | Purpose |
|---|---|
| `packages/core/src/scopes/types.ts` | Scope levels, target kinds, settings, `ScopeRuleRecord`, `ScopeResolveInput`, `ScopeResolveResult`, `ProjectConfigLoadResult`. |
| `packages/core/src/scopes/repository.ts` | `ScopeRulesRepo` (CRUD on `scope_rules` in `athanga.db`). |
| `packages/core/src/scopes/project-config.ts` | `ProjectConfigLoader` (cached, 64 KB cap, `resolveInsideRoot`, strict `projectConfigV1Schema`, `FileWatcherService` invalidation, plain warnings). |
| `packages/core/src/scopes/resolver.ts` | `ScopeResolver` (precedence chain, global `block`, `plugin < server < tool`, `agent < thread`, untrusted narrowing, agent `tools` narrowing, stale-rule ignoring). |
| `packages/core/src/scopes/index.ts` | Re-exports. |
| `packages/core/src/services/scopes.ts` | `ScopesService` (`scopes.resolve`, `scopes.listRules`, `scopes.setRule`, `scopes.removeRule`, `scopes.loadProjectConfig`, owner `M11`). |
| `packages/core/test/scopes.test.ts` | Complete test suite covering all required scenarios. |

---

## D. TASK LIST

1. **Task 1 — Migration 4 (`scope_rules`) + `ScopeRulesRepo` + `ToolContext` fields (small)**
   - Add Migration 4 in `migrations.ts`, update `DOCS/table-register.md` and `db.test.ts`.
   - Create `scopes/types.ts`, `scopes/repository.ts`; add `mode`/`agentId`/`threadId`/`agentAllowedTools` to `tools/types.ts` and `setTrust` to `ProjectsLookupRepo`. Commit.

2. **Task 2 — Cached `ProjectConfigLoader` + `ScopeResolver` (medium)**
   - Create `scopes/project-config.ts` (64 KB cap, `resolveInsideRoot`, strict schema, `FileWatcherService` invalidation, warnings).
   - Create `scopes/resolver.ts` and `scopes/index.ts`. Commit.

3. **Task 3 — `ScopesService` (`scopes.*`) + `CoreHost` & `ToolRegistry` wiring (medium)**
   - Create `packages/core/src/services/scopes.ts` (trust check on runnable `setRule`, `projectId`-only `loadProjectConfig`).
   - Wire into `host.ts` (`toolRegistry.setScopeChecker(...)`) and `packages/core/src/index.ts`. Commit.

4. **Task 4 — Tests (`scopes.test.ts`), verification & close (medium)**
   - Write comprehensive tests covering all 10 Gate 1 conditions.
   - Run Prettier (touched files), `pnpm typecheck`, `pnpm lint`, `pnpm build`, `vitest run --maxWorkers=4`, and `pnpm --filter @athanga/desktop smoke`.
   - Update `PROGRESS.md`, commit, tag `wp-12-done`, present Completion Report.

---

## E. INTERFACES

### Migration 4 (`scope_rules`)
```sql
CREATE TABLE scope_rules (
  id TEXT PRIMARY KEY,
  level TEXT NOT NULL CHECK (level IN ('global', 'mode', 'project', 'agent', 'thread')),
  scope_id TEXT NOT NULL DEFAULT '',
  target_kind TEXT NOT NULL CHECK (target_kind IN ('tool', 'server', 'plugin')),
  target_id TEXT NOT NULL,
  setting TEXT NOT NULL CHECK (setting IN ('on', 'off', 'inherit', 'block')),
  updated_at TEXT NOT NULL,
  UNIQUE(level, scope_id, target_kind, target_id)
);
```

### RPC Methods (namespace `scopes`, owner `M11`)
- `scopes.resolve`: `{ mode, projectId?, agentId?, threadId?, agentAllowedTools? }` → `{ tools, enabledNames, reasons, warnings }`
- `scopes.listRules`: `{ level?, scopeId? }` → `{ rules }`
- `scopes.setRule`: `{ level, scopeId?, targetKind, targetId, setting }` → `{ rule }` *(rejects `block` below `global`; rejects enabling runnable items in untrusted projects with `PERMISSION_DENIED`)*
- `scopes.removeRule`: `{ id }` → `{ ok: true }`
- `scopes.loadProjectConfig`: `{ projectId }` → `{ config, warnings }`

---

## F. TESTS (`packages/core/test/scopes.test.ts`)

1. **Master Plan example table:** `GitHub server` (Global On, Chat Inherit, Project Off → Off), `Shell tool` (Global On, Chat Off, Project Inherit → Off), `Untrusted plugin` (Global Block, Chat Inherit, Project On → Off).
2. **Global `block` wins everywhere:** beats `mode`, `project` (both file & DB), `agent`, `thread`, and tool-level overrides.
3. **Deciding-level `reason`:** explicitly names the deciding source (`"off: set by project (db)"`, `"off: set by project (config.json)"`, `"off: blocked globally"`, `"off: default for mcp"`, `"on: default for builtin"`).
4. **Untrusted `.athanga/config.json`:** can only narrow (`off`), never enable runnable items (`write`, `execute`, `network`, `mcp`, `plugin`).
5. **Trust required for `scopes.setRule`:** turning on a runnable item in an untrusted project fails with `PERMISSION_DENIED` until trusted.
6. **Config validation & security:** rejects `apiKey`, `trust`, `permissions`, unknown keys, malformed JSON, and files > 64 KB with a plain warning (never crashes).
7. **Cache & `FileWatcherService` invalidation:** editing `.athanga/config.json` invalidates the cached config cleanly.
8. **Precedence:** `plugin < server < tool` at same level; `agent < thread` at lowest level; DB `project` beats `.athanga/config.json`.
9. **Agent `tools` allow-list only narrows** (F-22), never widens an off/blocked tool.
10. **Stale rules ignored** for removed tools/servers/plugins.
11. **Live changes without restart** verified through `ToolRegistry.invoke()`.
12. **`scopes.loadProjectConfig`** takes `projectId` only and rejects symlink escape (`PATH_OUTSIDE_PROJECT`).

---

## G. SECURITY CHECKS

- `scopes.loadProjectConfig` never accepts raw renderer paths; uses `resolveInsideRoot()`.
- Global `block` cannot be bypassed by any lower level or file.
- Untrusted repo `.athanga/config.json` can only narrow, never grant runnable capabilities.
- Strict Zod validation blocks API keys, `trust`, and `permissions` fields in repo configs.
- Zero AI tools can edit scopes.

---

## H. DEFINITION OF DONE

- [ ] Master Plan example table produces exact expected results.
- [ ] Global `block` stays off everywhere.
- [ ] Every result includes a plain reason naming the deciding level.
- [ ] DB project rules beat `.athanga/config.json`; untrusted files only narrow.
- [ ] `scopes.loadProjectConfig` takes `projectId` only and enforces path containment.
- [ ] Broken/oversized config ignored with warning; invalidated via `FileWatcherService`.
- [ ] Stale rules ignored cleanly.
- [ ] Live changes apply without restart via `ToolRegistry`.
- [ ] Typecheck, lint, build, all tests, and Electron smoke pass.
- [ ] `PROGRESS.md` updated and repo tagged `wp-12-done`.

---

## I. HOW YOU CAN TRY IT (PowerShell)

```powershell
pnpm exec vitest run packages/core/test/scopes.test.ts
```
Expected: all 12 scope tests pass, demonstrating the Master Plan table, global `block`, untrusted config narrowing, cache invalidation, and live `ToolRegistry` gating.

---

## J. RISKS AND OPEN POINTS

- Full Scopes table UI and project-trust confirmation prompt ship in `WP-22` / `WP-30` once projects, MCP servers, and plugins exist to display as rows.

---

## K. REQUEST

**Do you approve this plan, or what do you want changed?**
