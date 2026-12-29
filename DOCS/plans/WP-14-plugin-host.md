# IMPLEMENTATION PLAN: WP-14 · M10-A Plugin host (local folders)

Date: 2026-12-29  
Status: **DONE (implemented & verified on `wp-14-plugin-host`)**  
Branch (once approved): `wp-14-plugin-host`  
Follows: `DOCS/ATHANG_MASTER_PLAN.md` (§2.4, WP-14, M10-A, F-02, F-03, F-31, F-37, F-41) and `SKILLS FOR CODING/ANDREJ`

---

## Change Request note: `CR-009` (reversing `CR-004`)
Per user correction at Gate 1 (2026-12-29):
- **Athanga WILL be sold** via a **one-time license key (`WP-31` / `M24` restored to the roadmap)**.
- Third-party plugin licenses therefore **matter** before bundling/distribution.
- **No third-party plugins** are bundled in the repo or installer — only our own original test fixtures.
- On Gate 2 approval, `CR-009` will be appended to `DECISIONS.md` superseding `CR-004` (and `PROGRESS.md` will restore `WP-31 · M24 Licensing` to `TODO`).

---

## A. Goal and Scope

**Included (M10-A):**
1. **Manifest & folder parser** following the current Claude Code plugin specification (`.claude-plugin/plugin.json`, `skills/*/SKILL.md`, `commands/*.md`, `agents/*.md`, `hooks/hooks.json`, `.mcp.json`, `${CLAUDE_PLUGIN_ROOT}`).
2. **YAML frontmatter parsing** using the maintained **`yaml@2.9.1`** package (ISC license, zero dependencies, CVE-2026-33532 patched in `2.8.3+`).
3. **Grant-gated inspection & staging install** (`F-02`): `plugins.inspect` / `plugins.install` never accept an arbitrary raw path from the screen — only a Main-dialog folder grant or a granted `projectId` (+ optional contained `subpath`).
4. **Stage → hash → preview → atomic move:** Copy eligible files to `<dataDir>/plugins/.staging/<stagingId>/`, SHA-256 hash the staged copy, build preview from it, re-hash on `install`, reject on any change, and move into `<dataDir>/plugins/<pluginId>/<versionOrHash>/`. Runtime **always** reads only the installed copy.
5. **Strict copy & Windows path limits:** file count, total size, per-file size, directory depth, frontmatter size; skip `.git` and `node_modules`; reject escaping symlinks; validate Windows reserved device names, spaces, and long paths.
6. **Lazy skills registered with M6 (`F-31`) + read-only `Skill` tool:** Only skill `name` + `description` (capped) enter the prompt (total list capped at 1,000 tokens); full body is loaded on demand by the read-only `Skill` tool strictly inside that plugin's installed directory. `allowed-tools` is ignored (never grants/changes M12 permissions).
7. **Slash commands & chat `/` menu:** Expose active plugin commands via `plugins.commands` and a minimal plain black-and-white `/` picker in `ChatPanel.tsx`. Built-in commands win short-name clashes; `/plugin-name:command` always works. Shell syntax (`` !`...` `` and fenced ```` ```! ... ``` ````) is **flagged, never executed**; `$ARGUMENTS` (and `$ARGUMENTS[n]` / `$1`..`$9`) is plain-text replacement only.
8. **Bundled MCP servers → M9 (`WP-13`):** Support **both** `.mcp.json` and `plugin.json.mcpServers` (inline object or `./path.json`); reject duplicate server names across the two; expand `${CLAUDE_PLUGIN_ROOT}` to the **final installed copy path** before registering in M9 so M9's SHA-256 fingerprint covers the resolved command; each server requires its own separate `mcp.approve`.
9. **Agent files stored (not activated):** Record discovered `agents/*.md` relative paths in `plugin_installs.agent_files_json` for `WP-18` to import later.
10. **Per-plugin on/off via M11 scopes:** Newly installed plugins start **Off everywhere**. Turning a plugin On/Off toggles its skills, commands, and bundled MCP servers together (disable/remove clears all parts immediately).
11. **SQLite `plugin_installs` (Migration 6)**, **`plugins.*` RPC service**, **4 original test fixtures** (valid sample, broken manifest, symlink escape, shell-syntax command), comprehensive tests, and **`demo-plugins.mjs`**.

**Explicitly NOT included (deferred):**
- Running plugin hooks (`hooks/hooks.json`) and activating plugin subagents (`agents/*.md`) → **`WP-29` (`M10-B`)**.
- Importing `agents/*.md` into the agent library → **`WP-18`**.
- Marketplaces, git URL installation, and manual updates from git → **`WP-29` (`M10-B`)**.
- Language servers (`lspServers`), background `monitors`, and interactive `userConfig` prompts → listed as `unsupportedParts`.
- Executing shell/file tools triggered inside slash commands → **`WP-20`** (commands expand prompt text only in M10-A).
- Full Settings → Extensions / Scopes management UI → **`WP-15` (`M23-B`)**.
- Bundling any third-party plugins (none bundled).

---

## B. Decisions Made (all 13 Gate 1 conditions + live checks)

| # | Decision | Detail |
|---|---|---|
| 1 | **YAML library (`yaml@2.9.1`)** | Live-checked via `npm view yaml` on `2026-12-29` (cutoff `2026-12-15`): version `2.9.1`, released `2026-09-11`, **ISC** license (commercial-safe), 0 runtime dependencies, `686 KB` unpacked. Advisory `GHSA-48c2-rrv3-qjmp` / `CVE-2026-33532` (deeply nested YAML stack overflow) affected `< 2.8.3` and is **patched in `2.8.3+`**. We pin `"yaml": "2.9.1"` exactly, cap frontmatter input at **16 KB**, pass `maxAliasCount: 25`, and catch `RangeError` / `YAMLParseError` cleanly. |
| 2 | **No raw paths from screen (`F-02`)** | `plugins.inspect` accepts a discriminated union: `{ source: 'grant', path }` (must match `ControlChannel.hasFolderGrant(path)`) or `{ source: 'project', projectId, subpath? }` (resolved via `projects` table + `resolveInsideRoot`). Anything else fails with `PERMISSION_DENIED`. |
| 3 | **Stage → hash → preview → move** | `inspect` copies eligible files to `<dataDir>/plugins/.staging/<stagingId>/` with zero child processes, computes a deterministic SHA-256 over all sorted `(relPath, fileBytes)`, and parses the preview strictly from the staged copy. `install({ stagingId, expectedHash })` re-hashes the staged copy, rejects any mismatch, then atomically renames it into `<dataDir>/plugins/<name>/<version>/`. Abandoned staging folders are deleted on `discardStaging`, mismatch, or startup (> 1 h old). |
| 4 | **Copy limits & Windows safety** | Max **200 files**, max **10 MB** total, max **1 MB** per file (`64 KB` for JSON manifests, `256 KB` for Markdown, `16 KB` for YAML frontmatter), max **10 levels** depth. Skips `.git` and `node_modules`. Checks `lstatSync` and rejects any symlink escaping the plugin root (or broken/dangling symlink). Rejects Windows reserved names (`CON`, `PRN`, `AUX`, `NUL`, `COM1`–`COM9`, `LPT1`–`LPT9`, with/without extensions), trailing dots/spaces, and illegal characters. Handles paths with spaces and long paths (`\\?\` extended-length fallback on Windows when path length ≥ 240 chars). |
| 5 | **Read-only `Skill` tool & prompt caps** | Registered once with `ToolRegistry` (`source: 'plugin'`, `risk: 'read'`). Reads only `SKILL.md` (and optional `./` companion markdown inside that skill's folder via `resolveInsideRoot`) strictly from the plugin's installed copy when the plugin is active/in-scope. Never runs scripts, never writes files, never modifies permissions. `allowed-tools` in frontmatter is stored as `ignoredAllowedTools` and never applied. Caps: `name` ≤ 64 chars, `description` ≤ 240 chars, max **64 skills/plugin**, total prompt skill catalog ≤ **1,000 tokens** (excess summarized as `[+N more skills omitted]`). |
| 6 | **Shell syntax blocked; `$ARGUMENTS` plain text** | Confirmed in current Claude Code docs: inline `` !`cmd` `` and fenced ```` ```! ... ``` ```` execute shell commands before prompt submission, and `$ARGUMENTS` / `$ARGUMENTS[n]` / `$0`–`$9` pass arguments. Athanga M10-A **never executes** shell syntax; it flags both patterns in `warnings` and `hasShellSyntax: true` during preview, leaves them literal, and replaces `$ARGUMENTS` / `$ARGUMENTS[n]` / `$1`–`$9` strictly as plain text. |
| 7 | **Clashes & missing versions** | Built-in app commands (`/help`, `/clear`, `/new`, `/model`, `/status`, `/plugin`, `/settings`) **always win** short `/name`. `/plugin-name:command` **always works** for active plugin commands. If two active plugins share short name `foo`, unqualified `/foo` returns an ambiguity error listing both `/a:foo` and `/b:foo`. Installing a plugin with the same `name` as an existing install acts as a **manual update preview** (sets `replacesExisting: true`, keeps old copy untouched until approved, resets approval if `contentHash` changes). Missing `manifest.version` computes `version = 'hash-' + contentHash.slice(0, 12)` (`versionSource: 'content_hash'`). |
| 8 | **Per-plugin on/off** | Controlled per plugin via M11 `ScopeResolver` (`targetKind: 'plugin'`, `targetId: plugin.id`). Installed plugins start **Off everywhere** until enabled (globally, per mode, or per project). Skills, slash commands, and bundled MCP servers all follow the plugin's effective scope state. |
| 9 | **Agent files stored only** | Discovered `agents/*.md` relative paths are stored in `plugin_installs.agent_files_json` for `WP-18`. Never activated or executed; listed under `unsupportedParts` alongside `hooks`, `lspServers`, `monitors`, and `userConfig`. |
| 10 | **`.mcp.json` AND `plugin.json.mcpServers`** | **Both are supported** (matching Claude Code spec). `plugin.json.mcpServers` accepts either an inline server map object or a `./relative.json` path strictly inside the plugin root. Duplicate server names across `.mcp.json` and `plugin.json.mcpServers` fail validation cleanly. `${CLAUDE_PLUGIN_ROOT}` is expanded to the **final installed copy path** before registering in M9 `McpManager` (`source: 'plugin:<pluginId>'`), so M9's SHA-256 fingerprint covers the exact resolved command, args, cwd, and envKeys. Bundled servers start `unapproved` and require separate `mcp.approve`. |
| 11 | **Installed-copy-only runtime** | Runtime reads **exclusively** from `plugin_installs.install_path` under `<dataDir>/plugins/<name>/<version>/`. Deleting or modifying the original source folder after install has zero effect. |
| 12 | **No third-party plugins bundled** | Only original test fixtures live under `packages/core/test/fixtures/plugins/`. |
| 13 | **`McpManager` plugin linkage** | Derive `parentPluginId` from `mcp_servers.source` when prefixed with `'plugin:'` (zero new DB column on `mcp_servers`), so M11 scopes govern bundled MCP tools under `plugin < server < tool` automatically. |

---

## C. Files

**To update (docs & deps):**
- `DECISIONS.md` — add `CR-009` (supersedes `CR-004`: one-time license key in WP-31; still no third-party plugins bundled) and record `yaml@2.9.1` tech check.
- `PROGRESS.md` — restore `WP-31 · M24 Licensing` to `TODO` (per `CR-009`) and track WP-14 progress.
- `packages/core/package.json` & `pnpm-lock.yaml` — add exact `"yaml": "2.9.1"`.

**To create (`packages/core/src/plugins/`):**
- `packages/core/src/plugins/types.ts` — Zod schemas & TS types (`plugin.json`, `SKILL.md`, commands, staging preview, `PluginInstallRecord`, `PluginPublicView`, unsupported parts, warnings).
- `packages/core/src/plugins/staging.ts` — safe recursive copy with limits (files, bytes, depth), `.git`/`node_modules` skip, symlink-escape rejection, Windows path validation (reserved names, spaces, long paths), deterministic SHA-256 directory hasher, staging cleanup.
- `packages/core/src/plugins/parser.ts` — `yaml@2.9.1` frontmatter parser (16 KB cap, `maxAliasCount: 25`, catches `RangeError`/`YAMLParseError`), manifest validator, component discovery (`skills/`, `commands/`, `agents/`, `hooks/`, `.mcp.json` + `plugin.json.mcpServers`), shell-syntax detector (`` !`...` `` / ```` ```! ````), `$ARGUMENTS` plain-text expander, `${CLAUDE_PLUGIN_ROOT}` resolver.
- `packages/core/src/plugins/repository.ts` — SQLite CRUD for `plugin_installs`.
- `packages/core/src/plugins/manager.ts` — `PluginManager`: grant-gated `inspect`, hash-checked `install`, `discardStaging`, `list`, `get`, `remove`, active-scope queries (for M6 skill catalog, slash commands, `Skill` tool), bundled MCP sync/cleanup, startup recovery & broken-state handling.
- `packages/core/src/plugins/skill-tool.ts` — read-only `Skill` tool registered with `ToolRegistry`.
- `packages/core/src/plugins/index.ts` — barrel exports.

**To create (service, fixtures, tests, demo):**
- `packages/core/src/services/plugins.ts` — `PluginsService` (`plugins.*` RPC namespace).
- `packages/core/test/fixtures/plugins/sample-plugin/` — original sample Claude Code plugin (`.claude-plugin/plugin.json`, `skills/greeter/SKILL.md` with `allowed-tools` to prove it is ignored, `commands/hello.md` with `$ARGUMENTS`, `agents/reviewer.md`, `hooks/hooks.json`, `.mcp.json`).
- `packages/core/test/fixtures/plugins/broken-plugin/` — invalid `plugin.json` schema/JSON.
- `packages/core/test/fixtures/plugins/shell-syntax-plugin/` — command with `` !`echo PWNED` `` and fenced ```` ```! ```` + `$ARGUMENTS`.
- `packages/core/test/plugins.test.ts` — comprehensive unit + integration tests (symlink escape & Windows edge-case fixtures created dynamically in temp dirs so git checkouts on Windows never break!).
- `packages/core/scripts/demo-plugins.mjs` — interactive demo turning the sample plugin **On for one project**, verifying skill catalog, `Skill` tool, `/sample-plugin:hello World`, bundled MCP server waiting unapproved, then disabling/removing.

**To modify (minimal surgical edits):**
- `packages/core/src/db/migrations.ts` — Migration 6: `plugin_installs`.
- `packages/core/src/context/types.ts` & `packages/core/src/context/engine.ts` — optional `skillCatalogProvider` hook so M6 (`F-31`) merges active plugin skill metadata (≤ 1,000 tokens) into the system prompt cleanly.
- `packages/core/src/mcp/manager.ts` — derive `parentPluginId` from `source: 'plugin:<id>'` when registering tools and checking scopes; add `removeBySourcePrefix` / helper to stop & remove all servers for a plugin on uninstall/disable.
- `packages/core/src/tools/registry.ts` — optional helper if needed (note: `Skill` tool itself is registered once and enforces active plugin + scope checks on each call).
- `packages/core/src/services/chat.ts` — accept optional slash-command resolver hook? No: keep ChatService untouched unless needed; renderer resolves `/` menu via `plugins.commands` + `plugins.expandCommand` and sends expanded prompt text via existing `chat.send` (smallest change, ANDREJ #2/#3!).
- `packages/core/src/host.ts` — instantiate `PluginInstallRepo`, `PluginManager`, `Skill` tool, `PluginsService`, wire `skillCatalogProvider` into `ContextEngine`, wire `onShutdown` cleanup of abandoned staging dirs if needed.
- `packages/core/src/index.ts` — export `./plugins/index.js` and `./services/plugins.js`.
- `packages/core/test/db.test.ts` — update expected latest schema version `5 → 6`, assert `plugin_installs` table, adjust synthetic migration test `6 → 7`.
- `apps/desktop/src/renderer/src/components/ChatPanel.tsx` — minimal plain black-and-white `/` command autocomplete popup when input starts with `/`, listing built-in commands (winning clashes) and active plugin commands (`plugins.commands`), inserting or expanding via `plugins.expandCommand` on send.

---

## D. Task List (build order)

1. **Task 1 — Change request + `yaml@2.9.1` dependency** *(small)*  
   - Add `CR-009` and `yaml@2.9.1` entry to `DECISIONS.md`; restore `WP-31` in `PROGRESS.md`; install `yaml@2.9.1` in `@athanga/core` (exact pin, unsandboxed per Windows rule).  
   - Verify: `pnpm typecheck; pnpm build`.

2. **Task 2 — Migration 6 (`plugin_installs`) & repository** *(small)*  
   - Add Migration 6 in `packages/core/src/db/migrations.ts`; create `plugins/types.ts` and `plugins/repository.ts`; update `packages/core/test/db.test.ts`.  
   - Verify: `pnpm exec vitest run packages/core/test/db.test.ts`.

3. **Task 3 — Safe staging copy, hashing & Windows path hygiene** *(medium)*  
   - Create `plugins/staging.ts`: limits (200 files, 10 MB total, 1 MB/file, 10 depth), skip `.git` / `node_modules`, symlink escape rejection, Windows reserved names / trailing dots / illegal chars / spaces / long path support, deterministic SHA-256 content hash, atomic move, staging cleanup.  
   - Verify: unit assertions in `plugins.test.ts` (part 1: traversal, symlink escape, limits, Windows paths, zero child process).

4. **Task 4 — Manifest, YAML frontmatter, component & shell-syntax parser** *(medium)*  
   - Create `plugins/parser.ts` using `yaml@2.9.1` (16 KB cap, `maxAliasCount: 25`, error catching). Parse `plugin.json` (optional), `skills/*/SKILL.md`, `commands/*.md`, `agents/*.md`, `hooks/hooks.json`, `.mcp.json` + `plugin.json.mcpServers` (duplicate rejection), unsupported parts, shell syntax flagging (`` !`...` `` and ```` ```! ````), `$ARGUMENTS` plain-text expander, `${CLAUDE_PLUGIN_ROOT}` resolver.  
   - Verify: unit assertions in `plugins.test.ts` (broken manifest, unsupported parts, `allowed-tools` ignored, shell syntax not executed, missing version hash, dual MCP config).

5. **Task 5 — M6 skill catalog hook, `Skill` tool, M9 plugin linkage & `PluginManager`** *(large)*  
   - Add `skillCatalogProvider` (1,000-token cap) to `ContextEngine`.  
   - Update `McpManager` to derive `parentPluginId` from `source: 'plugin:<id>'` and clean up plugin servers on disable/remove.  
   - Create `plugins/skill-tool.ts` and `plugins/manager.ts`.  
   - Verify: integration tests covering sample install, disable removes skills+commands+servers, staging change rejection, source deleted after install, scope On/Off per project.

6. **Task 6 — `PluginsService` RPC & `CoreHost` wiring** *(medium)*  
   - Create `packages/core/src/services/plugins.ts` (`plugins.*`), wire into `CoreHost` (`host.ts`) and export in `index.ts`.  
   - Verify: `pnpm typecheck; pnpm lint; pnpm build` + RPC-level tests in `plugins.test.ts`.

7. **Task 7 — Minimal `/` menu in `ChatPanel.tsx`** *(small)*  
   - Plain black-and-white `/` dropdown in `ChatPanel.tsx` using `plugins.commands` (showing built-in vs `/plugin-name:command`, ambiguity warnings) and `plugins.expandCommand`.  
   - Verify: `pnpm typecheck; pnpm lint; pnpm build; pnpm --filter @athanga/desktop smoke`.

8. **Task 8 — Fixtures, full tests, demo script & close** *(medium)*  
   - Finalize fixtures under `packages/core/test/fixtures/plugins/` and complete `packages/core/test/plugins.test.ts`.  
   - Create `packages/core/scripts/demo-plugins.mjs` (turns plugin On for one project!).  
   - Run full Prettier, `typecheck`, `lint`, `build`, `vitest run --maxWorkers=4`, `demo-plugins.mjs`, Electron smoke test.  
   - Update `PROGRESS.md`, commit, tag `wp-14-done`, present §2.6 Completion Report.

---

## E. Interfaces

### Table: `plugin_installs` (Migration 6, owner `M10`)
```sql
CREATE TABLE plugin_installs (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  display_name TEXT NULL,
  version TEXT NOT NULL,
  version_source TEXT NOT NULL CHECK (version_source IN ('manifest', 'content_hash')),
  description TEXT NOT NULL DEFAULT '',
  content_hash TEXT NOT NULL,
  approved_hash TEXT NULL,
  install_path TEXT NOT NULL,
  source_kind TEXT NOT NULL CHECK (source_kind IN ('grant', 'project')),
  source_label TEXT NOT NULL,
  manifest_json TEXT NOT NULL,
  skills_json TEXT NOT NULL DEFAULT '[]',
  commands_json TEXT NOT NULL DEFAULT '[]',
  agent_files_json TEXT NOT NULL DEFAULT '[]',
  mcp_server_ids_json TEXT NOT NULL DEFAULT '[]',
  unsupported_json TEXT NOT NULL DEFAULT '[]',
  warnings_json TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL CHECK (status IN ('installed', 'broken')) DEFAULT 'installed',
  last_error TEXT NULL,
  installed_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
```
> Runtime reads **only** from `install_path` (under `<dataDir>/plugins/<name>/<version>/`), never from the original source folder.

### RPC namespace: `plugins.*`
| Method | Params | Result |
|---|---|---|
| `plugins.inspect` | `{ source: { kind: 'grant', path } \| { kind: 'project', projectId, subpath? } }` | `{ stagingId, contentHash, name, displayName?, version, versionSource, description, replacesExisting, existingVersion?, skills[], commands[], mcpServers[] (resolved preview), agentFiles[], unsupportedParts[], warnings[], skippedCounts }` |
| `plugins.install` | `{ stagingId, expectedHash }` | `PluginPublicView` (moves staged copy, records DB, registers bundled MCP servers as `unapproved`, starts **Off** in M11 scopes) |
| `plugins.discardStaging` | `{ stagingId }` | `{ ok: true }` |
| `plugins.list` | `{}` | `{ plugins: PluginPublicView[] }` |
| `plugins.get` | `{ id }` | `PluginPublicView` |
| `plugins.remove` | `{ id }` | `{ ok: true }` (removes skills, commands, bundled MCP servers, DB row, and installed copy folder) |
| `plugins.setEnabled` | `{ id, enabled, projectId? }` | `{ ok: true, enabled }` (thin convenience wrapper writing an M11 `scope_rules` row at `global` or `project` level with `targetKind: 'plugin'`) |
| `plugins.commands` | `{ projectId?, mode?, threadId?, agentId? }` | `{ commands: [{ trigger, namespacedTrigger, pluginId, pluginName, name, description, hasShellSyntax, shadowedByBuiltin, ambiguousWith[] }] }` |
| `plugins.expandCommand` | `{ trigger, argsText?, projectId?, mode?, threadId?, agentId? }` | `{ text, pluginId, commandName, hasShellSyntax, warnings[] }` |

### Built-in read-only tool
- `Skill` (`source: 'plugin'`, `risk: 'read'`, registered in `ToolRegistry`): `{ name: string, companionPath?: string }` → reads `SKILL.md` (or contained `./` markdown file inside that skill's folder) **only** if the plugin is installed and enabled by M11 scopes for the current `ToolContext`.

### Stream events
- Existing `scopes` and `mcp` streams fire when plugin scope or bundled MCP state changes; add minimal `plugins` stream (`installed`, `removed`, `updated`) so UI/tests stay live without restart.

---

## F. Tests (`packages/core/test/plugins.test.ts` + `db.test.ts`)

1. **Sample plugin end-to-end:** inspect → preview → approve/install → turn On for one project → skill metadata appears in M6 context (body absent until `Skill` tool called) → `Skill` tool reads full body → `/sample-plugin:hello World` expands `$ARGUMENTS` → bundled MCP server registered as `unapproved` (never auto-started).
2. **Disable & remove clear everything:** turning plugin Off (or calling `plugins.remove`) immediately removes its skills from M6, commands from `plugins.commands`, blocks `Skill` tool calls, and stops/removes its bundled MCP servers.
3. **Broken manifest handled:** invalid JSON / bad schema / invalid strict object returns a clear structured error without stopping Core or affecting other plugins.
4. **Traversal & symlink escape rejected:** `../` paths in `plugin.json`, `subpath`, or `Skill.companionPath` fail; symlink pointing outside the plugin root (created dynamically in temp dir) is rejected during `inspect`.
5. **Limits enforced:** > 200 files, > 10 MB total, > 1 MB single file, > 10 depth, > 16 KB YAML frontmatter rejected; `.git` and `node_modules` skipped cleanly.
6. **Unsupported parts flagged:** `hooks/hooks.json`, `agents/*.md`, `lspServers`, `monitors`, `userConfig` all appear in `unsupportedParts` (never silently dropped); `agent_files_json` stored without activating agents.
7. **`allowed-tools` ignored:** sample `SKILL.md` declares `allowed-tools: [Bash]`; verify M12 permissions are unchanged and the field is stored only as `ignoredAllowedTools`.
8. **Changed content after inspect rejected:** mutate a file inside `.staging/<stagingId>/` between `inspect` and `install`; verify `install` throws hash-mismatch error, deletes staging, and leaves `plugin_installs` untouched.
9. **Shell syntax never executed:** `shell-syntax-plugin` with `` !`node -e "..."` `` and fenced ```` ```! ```` is flagged (`hasShellSyntax: true`, warning present), marker file is **not** created on expansion, and `$ARGUMENTS` / `$1` is substituted strictly as plain text.
10. **Zero child processes during `inspect`/`install`:** spy on `node:child_process` (`spawn`, `exec`, `execFile`, `fork`, `spawnSync`, `execSync`) and assert **0 calls** during both `inspect` and `install`.
11. **Windows path tests:** folder with spaces, reserved device names (`CON`, `NUL`, `COM1.txt`), trailing dot/space, and long path handling (≥ 250 chars via extended-length safe path helper).
12. **Extra checks:** built-in command clash wins short name while `/plugin-name:command` still works; two-plugin short-name clash reports ambiguity; missing `version` uses `hash-<12>` content hash and changed content requires fresh approval; deleting source folder after install still runs plugin from `install_path`; `.mcp.json` + inline `plugin.json.mcpServers` both work with `${CLAUDE_PLUGIN_ROOT}` expanded before M9 fingerprint (duplicate name rejected); ungranted raw path rejected with `PERMISSION_DENIED`.
13. **DB test (`db.test.ts`):** schema version `6`, `plugin_installs` created, synthetic `6 → 7` upgrade test.

---

## G. Security Checks (§3.2)

- **No arbitrary paths from screen (`F-02`):** enforced in `plugins.inspect` (grant or `projectId` only).
- **TOCTOU prevention:** stage → hash → preview → re-hash → atomic move; never re-read source on install or runtime.
- **No code before approval:** 0 child processes spawned during `inspect`/`install`; bundled MCP servers stay `unapproved`; hooks & agents inactive.
- **Permission integrity:** `SKILL.md` `allowed-tools` never touches M12; `Skill` tool is strictly read-only and root-contained; shell syntax `` !`...` `` / ```` ```! ```` is never executed.
- **Path containment & DoS bounds:** `resolveInsideRoot` + `lstatSync` symlink check + file/byte/depth/YAML caps + `maxAliasCount: 25`.
- **Secrets:** `plugin.json`/`.mcp.json` values stay inside M9's redaction/vault pipeline; `Redactor` scrubs errors.
- **Third-party licenses (`CR-009`):** no third-party plugins bundled; only original fixtures.

---

## H. Definition of Done

- [ ] Sample Claude Code plugin works end-to-end (install from local folder, skills via M6 + `Skill` tool, slash commands, bundled MCP handed to M9 unapproved).
- [ ] Disabling or removing a plugin removes all its parts (skills, commands, bundled MCP servers).
- [ ] Broken manifest handled with a clear error without stopping the app.
- [ ] No plugin code runs before approval (and 0 child processes during inspect/install).
- [ ] All 13 Gate 1 conditions implemented and verified by tests.
- [ ] Prettier, `typecheck`, `lint`, `build`, full Vitest suite, `demo-plugins.mjs`, and Electron smoke test pass.

---

## I. How You Can Try It (Windows PowerShell)

```powershell
# 1. Run WP-14 plugin tests
pnpm exec vitest run packages/core/test/plugins.test.ts

# 2. Run interactive demo (turns sample plugin On for one project, proves skills/commands/MCP/disable)
node packages/core/scripts/demo-plugins.mjs

# 3. Launch app (smoke check)
pnpm --filter @athanga/desktop smoke
```

---

## J. Risks and Open Points

1. **Windows `renameSync` across volumes or AV locks:** staging dir lives inside `<dataDir>/plugins/.staging/` (same volume as `<dataDir>/plugins/<name>/<version>/`), minimizing cross-device errors. Add a brief note/fallback copy-then-delete only if AV triggers transient `EPERM`/`EBUSY`? Better to keep simple atomic `renameSync` and handle cleanup cleanly.
2. **Windows long paths (> 260 chars):** Node on Windows handles long paths in most APIs, and prefixing `\\?\` for extended paths resolves legacy MAX_PATH issues — tested explicitly in `plugins.test.ts`.
3. **Symlink creation in Windows tests without Developer Mode/Admin:** `fs.symlinkSync` for files can throw `EPERM` on locked-down Windows accounts; directory junctions (`type: 'junction'`) work without elevation! Test uses `symlinkSync(..., 'junction')` on Windows (and falls back cleanly to mocking/asserting real escaping target check if restricted).
4. **CR-009 wording check:** Confirm whether `CR-009` restores **one-time license key (`WP-31`) with no free trial / no subscription** (keeping the "no subscription/trial" spirit) and updates `M24` when we reach `WP-31`.

---

## K. Request

**Do you approve this plan (`WP-14 · M10-A Plugin host`), or what do you want changed?**  
*(Also please confirm `CR-009`: restore `WP-31` for a one-time license key — should we keep "no free trial / no subscription" in `CR-009`?)*
