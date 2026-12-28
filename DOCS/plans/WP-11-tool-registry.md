# IMPLEMENTATION PLAN: WP-11 · M8 Tool registry

Status: **Awaiting Gate 2 approval**
Branch: `wp-11-tool-registry` (to be created from `main` at `8edef87`)
Date: 2026-12-28

---

## A. GOAL AND SCOPE

**Goal:** Build the single `ToolRegistry` and all 9 Claude Code–compatible built-in tools (`Read`, `Glob`, `Grep`, `TodoWrite`, `Git`, `Write`, `Edit`, `Bash`, `WebFetch`) wired through one mandatory pipeline: scope check → AJV schema validation → `PermissionGuard` (M12) → execute with timeout/abort → secret redaction → head+tail output trim (16,000 chars) → audit/error return.

**Included:**
- `Tool` / `ToolContext` / `ToolRegistry` in `packages/core/src/tools/` (reusing `ToolDefinition` & `ToolResult` from `@athanga/shared`, `ajv@8.20.0`, `Environment` from WP-10, and `PermissionGuard`/`PermissionsService` from WP-09).
- Exact-pinned `@vscode/ripgrep@1.18.0` (MIT, released May 2026, no postinstall script) for fast `Grep` search (with safe JS fallback if unavailable).
- **Read group:**
  - `Read`: whole file or `offset`/`limit` lines via `SafeFileAccess`, records SHA-256 read snapshot for `Edit`/`Write` staleness checks; marks result `untrusted: true`.
  - `Glob`: recursive glob matching inside project root (ignoring `.git` / `node_modules`).
  - `Grep`: `@vscode/ripgrep` (`rg.exe`) with regex/literal, glob filter, case-insensitive, context lines, max matches (ignores `.git` / `node_modules`; checks `resolveInsideRoot`).
  - `TodoWrite`: updates per-context structured task list (`id`, `content`, `status`).
  - `Git` (read ops): `status`, `diff`, `log` via `GitService` (F-04).
- **Change & network group:**
  - `Write`: create/overwrite via `SafeFileAccess`; **requires prior `Read`** when overwriting an existing file and refuses if file changed since read.
  - `Edit`: exact string replacement (`old_string` → `new_string`, optional `replace_all`); **requires prior `Read`** and fails if file changed since read or `old_string` missing/ambiguous.
  - `Bash`: runs command through `DirectEnvironment` (`spawnManaged` + `killTree` + timeout); on Windows uses **Git Bash (`C:\Program Files\Git\bin\bash.exe`) if installed, else PowerShell**.
  - `Git` (`add`, `commit`): write risk tier, separately approved through `PermissionGuard`!
  - `WebFetch`: plain `fetch` with strict **SSRF guard** (blocks `localhost`, loopback, link-local, RFC1918/private/ULA IPv4 & IPv6, DNS-resolved IPs, and checks **every redirect hop** via `redirect: 'manual'`); marks result **`untrusted: true`** (taint rule F-18).
- Errors returned as readable `{ ok: false, content, untrusted }` results (never uncaught crashes).
- `ToolsService` (`tools.list`, `tools.setEnabled`, owner `M8`) registered on `CoreHost`.
- Standalone demo script (`packages/core/scripts/demo-tools.mjs`) exercising every tool **without any AI**, plus comprehensive unit/integration tests (`packages/core/test/tools.test.ts`).

**Explicitly NOT included:**
- Full M11 scope resolver (arrives in `WP-12`; stub hook in `ToolRegistry` ready to swap).
- MCP client and plugin host (`WP-13 · M9`, `WP-14 · M10`).
- Wiring tools into live Chat (`WP-20 · M20-B`) or Agent runs (`WP-17 · M15`).
- Packaging `asarUnpack` rule for `@vscode/ripgrep` (handled when bundling installers in `WP-33`; documented in `DECISIONS.md`).

---

## B. DECISIONS MADE

- **Windows shell for `Bash` (Gate 1 #1):** Git Bash if installed (`C:\Program Files\Git\bin\bash.exe` — verified present), else `powershell.exe -NoProfile -Command`.
- **Output trimming limit (Gate 1 #2):** **16,000 characters** per tool result, keeping head (`9,000` chars) + plain trim notice + tail (`6,000` chars) and setting `truncated: true`.
- **Package placement:** Place under `packages/core/src/tools/` (not a separate `packages/tools` workspace) so `ToolRegistry` uses `Environment` and `PermissionGuard` directly with zero circular dependencies between workspaces (`@athanga/shared` ← `@athanga/gateway` ← `@athanga/core` ← `@athanga/desktop`). Revisit only if another app needs tools standalone.
- **Dependencies (exact pinned, verified §2.8):**
  - `@vscode/ripgrep@1.18.0` (MIT, ~2026-05-07, per-platform `optionalDependencies`, zero postinstall script).
  - `ajv@8.20.0` (MIT, already pinned in `@athanga/gateway`; add exact pin to `@athanga/core`).
  - Recorded in `DECISIONS.md`.

---

## C. FILES

### Modified
| File | Purpose |
|---|---|
| `DECISIONS.md` | Record §2.8 check for `@vscode/ripgrep@1.18.0` and `ajv@8.20.0` in `@athanga/core`, plus `asarUnpack` reminder for WP-33. |
| `packages/core/package.json` | Add exact-pinned `@vscode/ripgrep@1.18.0` and `ajv@8.20.0`. |
| `packages/core/src/host.ts` | Instantiate `ToolRegistry` with all 9 built-in tools + `ToolsService` (`tools.*`). |
| `packages/core/src/index.ts` | Export `./tools/index.js` and `./services/tools.js`. |
| `PROGRESS.md` | Track task progress and close WP-11. |

### Created
| File | Purpose |
|---|---|
| `packages/core/src/tools/types.ts` | `Tool`, `ToolContext`, `ReadTracker`, `TodoItem`, `ScopeCheckFn`, `ToolExecutionOptions`. |
| `packages/core/src/tools/registry.ts` | `ToolRegistry` implementing the single pipeline (scope → AJV → M12 guard → approval wait → timeout/abort → redact → trim 16k → return). |
| `packages/core/src/tools/ssrf.ts` | `isBlockedIp()`, `assertSafePublicUrl()` (blocks loopback/private/link-local IPv4 & IPv6 + DNS check) and `safeWebFetch()` (manual redirect loop). |
| `packages/core/src/tools/builtin.ts` | All 9 Claude Code–compatible tools (`Read`, `Glob`, `Grep`, `TodoWrite`, `Git`, `Write`, `Edit`, `Bash`, `WebFetch`) + shell resolver (`resolveBashShell`). |
| `packages/core/src/tools/index.ts` | Re-exports. |
| `packages/core/src/services/tools.ts` | `ToolsService` (`tools.list`, `tools.setEnabled`, owner `M8`). |
| `packages/core/test/tools.test.ts` | Tests every tool on Windows (incl. paths with spaces), outside-project refusal, `Edit`/`Write` staleness check, `Bash` cancel leaves no process, 16k trim, `WebFetch` SSRF & redirect block, `untrusted` flag & taint, M12 guard enforcement, `tools.list`/`setEnabled`. |
| `packages/core/scripts/demo-tools.mjs` | Runnable no-AI script exercising the built-in tools through the real pipeline. |

---

## D. TASK LIST

1. **Task 1 — Add `@vscode/ripgrep@1.18.0` & `ajv@8.20.0` + update `DECISIONS.md` (small)**
   - Install in `packages/core` (`BypassSandbox: true` per Windows pnpm rule).
   - Update `DECISIONS.md`. Commit.

2. **Task 2 — `tools/types.ts`, `tools/registry.ts`, `tools/ssrf.ts` (medium)**
   - Build the single call pipeline (scope stub → AJV validate → M12 guard + optional `approvalHandler` → timeout/cancel → `Redactor` → 16,000-char head+tail trim → readable error return).
   - Build strict SSRF guard (`assertSafePublicUrl`, `safeWebFetch` with manual redirects). Commit.

3. **Task 3 — Built-in tools (`tools/builtin.ts`), `ToolsService`, `CoreHost` wiring (large)**
   - Implement Read group (`Read`, `Glob`, `Grep`, `TodoWrite`, `Git` read) and Change/Network group (`Write`, `Edit`, `Bash`, `Git` write/commit, `WebFetch`).
   - Add `packages/core/src/services/tools.ts` (`tools.list`, `tools.setEnabled`), wire into `CoreHost` and `packages/core/src/index.ts`. Commit.

4. **Task 4 — Tests (`tools.test.ts`), demo (`demo-tools.mjs`), verify & close (medium)**
   - Write comprehensive tests covering every requirement & security check.
   - Run Prettier (touched files), `pnpm typecheck`, `pnpm lint`, `pnpm build`, `vitest run --maxWorkers=4`, `node packages/core/scripts/demo-tools.mjs`, and `pnpm --filter @athanga/desktop smoke`.
   - Update `PROGRESS.md`, commit, tag `wp-11-done`, present Completion Report.

---

## E. INTERFACES

### RPC Methods (namespace `tools`, owner `M8`)
- `tools.list`: `{ source?: 'builtin' | 'mcp' | 'plugin' }` → `{ tools: Array<ToolDefinition & { enabled: boolean }> }`
- `tools.setEnabled`: `{ name: string, enabled: boolean }` → `{ ok: true, name, enabled }`

*(Direct `ToolRegistry.invoke()` is internal to Core and used by Agents in WP-17 and Chat tools in WP-20.)*

---

## F. TESTS

- All 9 built-in tools execute cleanly through `ToolRegistry` on Windows including paths with spaces.
- Outside-project paths refused with readable error (`PATH_OUTSIDE_PROJECT`) on `Read`, `Write`, `Edit`, `Glob`, `Grep`.
- `Edit` and overwriting `Write` fail if the file was not read first or changed on disk since `Read`.
- `Bash` shell resolves Git Bash (when installed) with PowerShell fallback; cancelling kills process cleanly.
- Output > 16,000 chars trimmed keeping start & end with `truncated: true`.
- `WebFetch` refuses `127.0.0.1`, `localhost`, `10.x`, `172.16.x`, `192.168.x`, `169.254.x`, `::1`, and **redirects** pointing to loopback/private addresses; normal public response carries `untrusted: true`.
- Guard enforced: `Write`, `Edit`, `Bash`, `Git commit`, `WebFetch` cannot run without M12 `allow` / approval; `deny` blocks immediately; `tainted` context propagates after `Read`/`WebFetch`.
- Invalid tool inputs return readable `ok: false` validation error instead of throwing/crashing.
- `tools.list` and `tools.setEnabled` toggle availability cleanly.

---

## G. SECURITY CHECKS

- **Rule 4 (Redactor):** Every tool output passes through `Redactor` before returning to model/caller.
- **Rule 5 (untrusted data):** `Read`, `Glob`, `Grep`, `WebFetch` mark `untrusted: true`; `ToolRegistry` marks `ctx.tainted = true` after any untrusted result so subsequent `network` calls re-trigger M12's taint rule (F-18).
- **Rule 6 (path containment):** File tools go strictly through `SafeFileAccess` / `resolveInsideRoot()`.
- **Rule 10 (SSRF):** `WebFetch` checks resolved DNS IPs + blocks private/loopback/link-local CIDRs both initially and on every redirect hop (`redirect: 'manual'`).
- **Rule 8 (clean env):** `Bash` and `Grep` run through `spawnManaged` (`cleanEnv` + `killTree`).

---

## H. DEFINITION OF DONE

- [ ] Every built-in tool works through the single pipeline.
- [ ] Nothing that changes things runs without the M12 guard.
- [ ] Results carry the `untrusted` flag correctly.
- [ ] Shell decision implemented (Git Bash if installed, else PowerShell).
- [ ] Output trimmed at 16,000 chars keeping head & tail.
- [ ] `Edit` / overwrite fails on unread or changed file.
- [ ] `WebFetch` blocks local/private addresses and redirects to them.
- [ ] Typecheck, lint, build, all tests, demo script, and Electron smoke pass.
- [ ] `PROGRESS.md` updated and repo tagged `wp-11-done`.

---

## I. HOW YOU CAN TRY IT (PowerShell)

```powershell
node packages/core/scripts/demo-tools.mjs
pnpm exec vitest run packages/core/test/tools.test.ts
```
Expected: runs `Write`, `Read`, `Edit`, `Glob`, `Grep`, `Bash`, `Git`, `TodoWrite`, and blocked `WebFetch` through the real `ToolRegistry` + `PermissionGuard`, prints redacted/trimmed results, and passes all `tools.test.ts` checks.

---

## J. RISKS AND OPEN POINTS

- **WP-33 reminder:** Remember to add `@vscode/ripgrep` to `asarUnpack` in `apps/desktop/electron-builder` config when creating release installers in `WP-33`.
- **DNS rebinding window:** Checking DNS via `dns.lookup` before `fetch()` prevents almost all SSRF; pinning the resolved IP in a custom dispatcher isn't needed for v1 but can be noted for Docker/hardening.

---

## K. REQUEST

**Do you approve this plan, or what do you want changed?**
