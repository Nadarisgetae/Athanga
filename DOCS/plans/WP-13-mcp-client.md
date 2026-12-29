# IMPLEMENTATION PLAN: WP-13 · M9 MCP client

Status: **Awaiting Gate 2 approval**
Branch: `wp-13-mcp-client` (to be created from `main` at `daf6dbb`)
Date: 2026-12-29

---

## A. GOAL AND SCOPE

**Goal:** Connect Athanga to external MCP servers (**tools only** per Gate 1 Q2) using the official v2 TypeScript SDK `@modelcontextprotocol/client@2.4.0`, supporting both current stateless Streamable HTTP / stdio servers and older stateful / legacy HTTP+SSE servers, with strict command fingerprinting, scope gating, M12 permissions, secret isolation, OAuth PKCE support, and capped/redacted logs.

**Included:**
- Migration 5 adding `mcp_servers` table (recording `source`: `'global'` or `projectId`, config, SHA-256 fingerprint, approval status, cached tool list, state, redacted last error & stderr tail).
- Exact-pinned `@modelcontextprotocol/client@2.4.0` (Apache-2.0, published `2026-10-23`).
- `.mcp.json` parser supporting Claude Code's `{ mcpServers: { ... } }` format with `${NAME}` secret references filled from `VaultStore` (internal-only, never logged or returned to UI).
- **Double-check transport compatibility FIRST (Condition #2):** build and run the legacy stateful + HTTP+SSE compatibility test right after installing `@modelcontextprotocol/client@2.4.0` (Task 1/2). If the v2 client cannot connect to older stateful or legacy HTTP+SSE servers, **STOP and raise an Issue** before proceeding.
- **Triple gate rule (Condition #5):** an MCP server runs and executes a tool **ONLY** when:
  1. It is **approved** (exact fingerprint match in `mcp_servers`), **AND**
  2. It is **switched ON in `M11` scopes** (default **Off**), **AND**
  3. **Each tool call passes `M12` `PermissionGuard`**.
- Command fingerprint covering exact `{ command, args, cwd, envKeys }` for stdio, and `{ url, secretNames }` for remote servers (Condition #4); `mcp.approve` requires the exact fingerprint that was shown.
- Unpinned-command warning helper flagging `npx -y`, `npx`, `uvx`, `pnpx`, `dlx`, etc. when not pinned to an exact version (Condition #3).
- Safe Windows base environment (`PATH`, `SystemRoot`, `TEMP`, `USERPROFILE`, plus `PATHEXT`/`COMSPEC`/`WINDIR`/`TMP` only as needed — minimal explicit list tested in unit tests!) plus configured variables only (Condition #10).
- Remote URL guard: **`https://` only**, plus loopback `http://127.0.0.1` / `http://[::1]` only for tests or when explicitly approved (`allowLoopbackHttp: true`) (Condition #11).
- Sanitized & length-limited tool names (`mcp__<server>__<tool>`, max 64 chars with short SHA-256 suffix if cut), capped/cleaned descriptions & schemas, max **64 tools per server**, and **server `instructions` NEVER injected into the system prompt** (Condition #8).
- Result handling: size limit (`16,000` chars via `ToolRegistry`), **text only** (image/binary blocks replaced with plain placeholder summary), `isError: true` mapped to `TOOL_FAILED` (`ok: false`), call timeout (`30 s`), cancel signal forwarded to server (Condition #9).
- Capped (8 KB) and `Redactor`-scrubbed captured server `stderr` (Condition #13).
- Server lifecycle: lazy start on first tool call, cached tool list, states (`stopped`, `starting`, `ready`, `needs_login`, `failed`), auto-restart crashed servers at most **3 times** with shared `backoff()`, stop all child processes via `killTree` on shutdown, Windows `.cmd` launcher support (`npx.cmd` via `cross-spawn`).
- Vault-backed **OAuth PKCE + state** helper (Condition #12): listener bound strictly to `127.0.0.1` on a random port (`0`), single-use callback with timeout (`120 s`), opens browser via Control Channel `openExternal` (F-01), stores tokens in `vault.json` as their **own kind (`oauth`)** and **never shown on the Keys page**.
- `McpService` (`mcp.*`, stream `mcp`, owner `M9`): `mcp.list`, `mcp.add`, `mcp.remove`, `mcp.approve`, `mcp.start`, `mcp.stop`, `mcp.loadProjectConfig` (`projectId` only, never a raw path!).
- Tests with **two sample servers** (older stateful/legacy HTTP+SSE style + current stateless Streamable HTTP / stdio style).

**Explicitly NOT included:**
- MCP resources and prompts (tools-only per Gate 1 Q2).
- MCP management UI screen (arrives in `WP-15` / `WP-30`).
- Live injection of MCP tools into Chat (`WP-20`) or Agents (`WP-17`).

---

## B. TECHNOLOGY CHECK (Condition #1 — raw `npm view` output)

Verified against `registry.npmjs.org` on **2026-12-29** (14-day cutoff: **2026-12-15**).
- `2.6.0` was published `2026-12-17` (12 days old — excluded by 14-day rule).
- `2.5.0` was published `2026-12-08` (21 days old — adds `@opentelemetry/api`).
- **`2.4.0` was published `2026-10-23` (67 days old — recommended: no unused OpenTelemetry dependency, matches `zod: ^4.2.0`, includes `2.3.0` cross-origin redirect fix).**

Raw `npm view @modelcontextprotocol/client@2.4.0 version license dependencies --json`:
```json
{
  "version": "2.4.0",
  "license": "Apache-2.0",
  "dependencies": {
    "zod": "^4.2.0",
    "jose": "^6.1.3",
    "cross-spawn": "^7.0.5",
    "eventsource": "^3.0.2",
    "pkce-challenge": "^5.0.0",
    "eventsource-parser": "^3.0.8",
    "@modelcontextprotocol/core": "2.4.0"
  }
}
```

Raw `npm view @modelcontextprotocol/core@2.4.0 version license dependencies --json`:
```json
{
  "version": "2.4.0",
  "license": "Apache-2.0",
  "dependencies": {
    "zod": "^4.2.0"
  }
}
```

**TypeScript `tsconfig` check:**
`tsconfig.base.json` already sets **`"types": ["node"]`** with pinned **`typescript@6.0.3`**, compatible with `@modelcontextprotocol/client@2.4.0` and `@types/node@26.6.12`.

---

## C. DECISIONS MADE (All 14 Gate 1 conditions)

1. Exact pin `@modelcontextprotocol/client@2.4.0` (Apache-2.0, `2026-10-23`); `tsconfig.base.json` already includes `"types": ["node"]`.
2. Verify v2 client works with older stateful / legacy HTTP+SSE server right after install; raise an Issue and stop if incompatible.
3. Unpinned-command detector (`isUnpinnedCommand()`) flags `npx -y`, `npx`, `uvx`, `pnpx`, `dlx` without `@x.y.z` / `==x.y.z` pin and attaches a plain warning to the approval metadata.
4. Fingerprint (`computeServerFingerprint()`) hashes canonical JSON of `{ transport, command, args, cwd, envKeys }` (stdio) or `{ transport, url, secretNames }` (remote). `mcp.approve` requires `{ id, fingerprint }` matching the current computed fingerprint.
5. **Triple gate:** server runs **only** if approved (`mcp_servers.approved_fingerprint === current`) **AND** switched on in `M11` scopes (default Off) **AND** every tool call passes `M12` `PermissionGuard`.
6. `mcp_servers.source` records `'global'` or `project_id`. `mcp.add` writes **only** to `athanga.db`, never into project files. Servers discovered from untrusted projects show state `'unapproved'` / label `'found, not approved'`.
7. `mcp.loadProjectConfig` takes `{ projectId }` only — never a raw path — and checks `resolveInsideRoot(project.path, '.mcp.json')`.
8. Tool naming: `sanitizeMcpToolName(server, tool)` lowercases/replaces non-`[a-zA-Z0-9_-]` with `_`, caps at 64 chars (appending `_<8-char-sha256>` if truncated); caps description at 500 chars (strips control chars); caps schema JSON at 16 KB; max **64 tools per server**; **never** adds server `instructions` to the system prompt.
9. Result handling: text only (image/binary/resource blocks summarized as `[Non-text MCP content omitted: <type/mime>]`), `isError: true` → `{ ok: false, content: 'TOOL_FAILED: ...', untrusted: true }`, call timeout `30_000 ms`, `AbortSignal` forwarded via SDK request options, trimmed at `16,000` chars by `ToolRegistry`.
10. Minimal safe base env on Windows: `['PATH', 'SystemRoot', 'TEMP', 'USERPROFILE']` (plus `PATHEXT` / `COMSPEC` only when needed for `.cmd` launch) + explicitly configured variables only. Tested directly.
11. Remote URL validation: `https://` only, plus loopback `http://127.0.0.1` / `http://[::1]` only when `allowLoopbackForTests` or `allowLoopbackHttp: true` (explicitly approved).
12. OAuth: PKCE (`S256`) + random `state` verification, callback HTTP server bound to `127.0.0.1` port `0` (random), single-use with 120 s timeout, browser opened via `ControlChannel.openExternal`, tokens stored inside `vault.json` with `kind: 'oauth'` (hidden from `vault.list` / Keys page!).
13. Server `stderr` buffered in a ring cap of **8,192 bytes** and scrubbed through `Redactor` before storage/exposure.
14. Test suite covers all required cases listed in Section F.

---

## D. FILES

### Modified
| File | Purpose |
|---|---|
| `DECISIONS.md` | Record §2.8 technology check for `@modelcontextprotocol/client@2.4.0`. |
| `packages/core/package.json` | Add exact-pinned `@modelcontextprotocol/client@2.4.0`. |
| `packages/core/src/db/migrations.ts` | Add Migration 5 (`mcp_servers`). |
| `packages/core/src/vault/vault-store.ts` | Add internal `kind: 'oauth'` token storage (`setOAuthToken` / `getOAuthToken` / `deleteOAuthToken`) hidden from `vault.list()` / Keys page! |
| `packages/core/src/host.ts` | Instantiate `McpManager` + `McpService` (`mcp.*`, stream `mcp`), register into `ToolRegistry` & `ControlChannel.openExternal`. |
| `packages/core/src/index.ts` | Export `./mcp/index.js` and `./services/mcp.js`. |
| `packages/core/test/db.test.ts` | Update schema version expectation (`4 → 5`) and include `mcp_servers`. |
| `DOCS/table-register.md` | Note Migration 5 `mcp_servers`. |
| `PROGRESS.md` | Track task progress and close WP-13. |

### Created
| File | Purpose |
|---|---|
| `packages/core/src/mcp/types.ts` | Server config, state, fingerprint, tool metadata, `.mcp.json` schema. |
| `packages/core/src/mcp/config.ts` | `.mcp.json` parser, `computeServerFingerprint()`, `isUnpinnedCommand()`, `sanitizeMcpToolName()`, description/schema caps, `validateMcpRemoteUrl()`, `buildMcpChildEnv()`. |
| `packages/core/src/mcp/repository.ts` | `McpServersRepo` CRUD on `mcp_servers`. |
| `packages/core/src/mcp/oauth.ts` | PKCE (`S256`) + `state` check + single-use `127.0.0.1:0` callback server with 120 s timeout. |
| `packages/core/src/mcp/manager.ts` | `McpManager`: SDK v2 transport wrapper (stdio + Streamable HTTP + legacy HTTP+SSE fallback), lazy start, max 3 crash restarts (`backoff()`), capped/redacted stderr, result sanitization, `ToolRegistry` registration, clean `killTree` shutdown. |
| `packages/core/src/mcp/index.ts` | Re-exports. |
| `packages/core/src/services/mcp.ts` | `McpService` (`mcp.list`, `mcp.add`, `mcp.remove`, `mcp.approve`, `mcp.start`, `mcp.stop`, `mcp.loadProjectConfig`, stream `mcp`). |
| `packages/core/test/mcp.test.ts` | Full suite with older stateful/HTTP+SSE sample server + current stateless Streamable HTTP + stdio sample server. |

---

## E. TASK LIST

1. **Task 1 — Install `@modelcontextprotocol/client@2.4.0`, inspect exports, update `DECISIONS.md` (small)**
   - Install exact-pinned `@modelcontextprotocol/client@2.4.0` in `packages/core` (`BypassSandbox: true`).
   - Inspect its exported transports (verify Streamable HTTP + SSEClientTransport + StdioClientTransport). Update `DECISIONS.md`. Commit.

2. **Task 2 — Migration 5 (`mcp_servers`) + Vault `oauth` tokens + `mcp/types.ts` & `mcp/config.ts` (medium)**
   - Add Migration 5, update `db.test.ts` and `DOCS/table-register.md`.
   - Add `setOAuthToken` / `getOAuthToken` / `deleteOAuthToken` to `VaultStore` (stored in `vault.json` under `oauthTokens`, excluded from `vault.list()`).
   - Create `mcp/types.ts`, `mcp/config.ts`, `mcp/repository.ts`. Commit.

3. **Task 3 — `mcp/oauth.ts` + `mcp/manager.ts` + `services/mcp.ts` + `CoreHost` wiring (large)**
   - Build OAuth PKCE loopback callback helper.
   - Build `McpManager` (triple gate check, lazy start, 3 crash restarts w/ `backoff()`, Streamable HTTP + legacy HTTP+SSE fallback + stdio w/ minimal safe Windows env & `.cmd` handling, capped/redacted stderr, text-only/error/timeout/cancel result handling, `instructions` ignored).
   - Add `McpService`, wire into `CoreHost` and `packages/core/src/index.ts`. Commit.

4. **Task 4 — Comprehensive tests (`mcp.test.ts`), verification & close (large)**
   - Build two real loopback/stdio sample servers inside the test suite (legacy stateful HTTP+SSE + current stateless Streamable HTTP + crashing stdio server).
   - Prove v2 client talks to older stateful/HTTP+SSE servers (if not, STOP and raise an Issue!).
   - Run Prettier (touched files), `pnpm typecheck`, `pnpm lint`, `pnpm build`, `vitest run --maxWorkers=4`, and `pnpm --filter @athanga/desktop smoke`.
   - Update `PROGRESS.md`, commit, tag `wp-13-done`, present Completion Report.

---

## F. TESTS (`packages/core/test/mcp.test.ts`)

1. Current-style stateless Streamable HTTP server connects & invokes `mcp__server__tool`.
2. Legacy stateful / HTTP+SSE server connects & invokes `mcp__server__tool` (Condition #2 proof).
3. Local stdio server on Windows connects, runs tool, marks output `untrusted: true`, and leaves zero orphan processes on stop.
4. Crash restarts capped at **3** with `backoff()`, then transitions to `failed`.
5. **No process created before approval**; untrusted project `.mcp.json` servers show as `"found, not approved"`.
6. **Changed command/cwd/url/secretNames invalidates approval**; `mcp.approve` rejects mismatched fingerprint.
7. **Triple gate enforced:** approved + scope Off fails; approved + scope On + M12 deny fails; approved + scope On + M12 allow runs.
8. **No secret in logs / stderr / errors**; `${NAME}` resolved internally from vault; stderr capped at 8 KB & redacted.
9. Minimal safe Windows base env verified (`PATH`, `SystemRoot`, `TEMP`, `USERPROFILE` + configured vars only; parent secret env vars NOT leaked).
10. Tool name sanitization & length-cap with short hash; description/schema caps; max 64 tools/server; server `instructions` never added to system prompt.
11. Unpinned command warning (`npx -y`, `uvx`) reported on approval metadata.
12. Remote `http://` (non-loopback) rejected; loopback `http://` allowed only for tests/explicit approval.
13. Result handling: non-text image/binary summarized cleanly, `isError: true` → `TOOL_FAILED`, timeout & cancel sent.
14. OAuth PKCE (`S256`) + `state` mismatch rejected + single-use callback + vault `oauth` token hidden from `vault.list()`.
15. `mcp.loadProjectConfig` takes `projectId` only and rejects symlink escape (`PATH_OUTSIDE_PROJECT`); `mcp.add` writes only to `athanga.db`.

---

## G. SECURITY CHECKS

- Nothing executes before exact fingerprint approval AND scope On AND M12 check.
- Untrusted project `.mcp.json` never starts automatically and never writes back to project files.
- Minimal safe Windows env + `Redactor` on stderr, errors, and tool outputs.
- Server `instructions` never enter the system prompt; all MCP outputs marked `untrusted: true`.
- OAuth uses PKCE + `state`, binds strictly to `127.0.0.1:0`, single-use timeout, vault-only storage hidden from Keys UI.

---

## H. DEFINITION OF DONE

- [ ] One local (stdio) and one remote (Streamable HTTP) sample server work on Windows.
- [ ] Older stateful/HTTP+SSE and current stateless servers both connect cleanly via `@modelcontextprotocol/client@2.4.0`.
- [ ] Crashes contained and capped at 3 restarts; zero orphan processes on stop.
- [ ] Nothing runs unapproved; changed fingerprint invalidates approval.
- [ ] Triple gate (`approved` AND `scope On` AND `M12`) enforced.
- [ ] No secrets in logs/stderr; minimal safe env verified; OAuth tokens hidden from Keys page.
- [ ] Tool name sanitization, caps, `instructions` exclusion, and `untrusted` flag verified.
- [ ] Typecheck, lint, build, all tests, and Electron smoke pass.
- [ ] `PROGRESS.md` updated and repo tagged `wp-13-done`.

---

## I. HOW YOU CAN TRY IT (PowerShell)

```powershell
pnpm exec vitest run packages/core/test/mcp.test.ts
```
Expected: all MCP tests pass (current stateless + legacy HTTP+SSE + stdio + approval fingerprinting + crash cap + OAuth PKCE + secret redaction + zero orphan processes).

---

## J. RISKS AND OPEN POINTS

- **Legacy HTTP+SSE in SDK v2.4.0:** explicitly tested right away in Task 4 (Condition #2); if unsupported or broken in `2.4.0`, we will stop and raise an Issue rather than working around silently.
- **MCP management UI:** ships in `WP-15` / `WP-30` once plugins (`WP-14`) are also ready.

---

## K. REQUEST

**Do you approve this plan, or what do you want changed?**
