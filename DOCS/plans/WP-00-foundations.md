# IMPLEMENTATION PLAN: WP-00 · Foundations

Status: **WAITING GATE 2** (do not build until approved)
Date: 2026-12-25
Branch (once approved): `wp-00-foundations`

---

## A. GOAL AND SCOPE

**Included:**
- Initialize Git inside `c:\Athanga` (keeping `DOCS/` and `SKILLS FOR CODING/` untouched).
- Set up a minimal `pnpm` workspace monorepo (no Turborepo) with TypeScript strict, ESLint, Prettier, Vitest, and GitHub Actions CI for Windows.
- Create `PROGRESS.md` and `DECISIONS.md` (recording all locked user decisions and Change Requests so far).
- Build `packages/shared`:
  - Zod-validated shared contracts matching Master Plan Part 5 (with approved updates: product name `Athanga`, no licensing/paywall contracts).
  - Four shared helpers: `Redactor`, `backoff()`, `tokens`, `ProcessManager`.
  - Small ID and UTC timestamp helpers (`newId`, `nowIso`).
- Build `packages/fake-provider`: a tiny zero-dependency (`node:http`) local OpenAI-compatible streaming test server supporting every required failure mode.
- Unit & integration tests covering every contract, helper (including real child-process tree killing on Windows), and fake-provider mode.

**Explicitly NOT included:**
- No Electron app, window, preload, or UI (`WP-01`).
- No Core daemon, RPC transport, or event bus runtime (`WP-02`).
- No SQLite / Drizzle database (`WP-03`).
- No `safeStorage` vault (`WP-04`).
- No `GitService`, `FileWatcher`, or `Environment`/`files` abstraction (`WP-10`).
- No licensing, paywalls, free trial, or `M24` code (removed by user decision).
- No edits to `DOCS/ATHANG_MASTER_PLAN.md` unless separately requested (amendments are recorded in `DECISIONS.md` per §0.5).

---

## B. DECISIONS MADE

### User decisions (locked)
1. **Product name:** `Athanga` (`.athanga/`, `ATHANGA.md`, `athanga.db`, `AthangaShell`, installer `Athanga`).
2. **Repository location:** `c:\Athanga` (keeping `DOCS/` and `SKILLS FOR CODING/` in place).
3. **Git hosting / CI:** GitHub (`https://github.com/Nadarisgetae/Athanga`); add Windows GitHub Actions workflow now. User pushes after a module or phase completes.
4. **Daily-limit retries (`WP-05`):** 3 retries on each failure type before switching to another key/provider with the same model.
5. **AI chat titles (`WP-08` / `WP-30`):** Enabled (`yes`).
6. **No paywalls / no free trial / no in-app licensing:** App has no license gate, no `license.canRun()`, no `LICENSE_INVALID` error code, no `license` event stream, no update-period gating, and no in-app Merchant of Record.

### Engineering & library choices
| Area | Choice | Reason |
|---|---|---|
| Monorepo tool | Plain `pnpm` workspaces (`pnpm-workspace.yaml`) | Simpler, zero extra dependency (ANDREJ #2). Turborepo can be added later if needed. |
| Helpers location | `packages/shared` | Matches Master Plan §3.1; avoids creating `packages/core` prematurely. |
| Fake provider location | `packages/fake-provider` (private dev package) | Keeps test-only `node:http` server out of the production `packages/shared` bundle that the renderer will later import. |
| Node.js target | `engines.node >= 24.0.0`; `.nvmrc` and CI use **Node 26 LTS** | Works with user's installed `v25.1.0` today while keeping CI on Active LTS (26 "Lithium"). |
| TypeScript | Exact `6.0.x` patch released ≤ 2026-12-11 (`typescript-eslint` peer range is `>=4.8.4 <6.1.0`) | Avoids TS 7 native-API breakage with `typescript-eslint` without a dual-compiler alias hack. |
| Zod | Exact `4.x` release ≤ 2026-12-11 (checked: `4.6.7`, Oct 2026, MIT) | Schema validation + TS type inference. |
| Vitest | Exact `5.x` release ≤ 2026-12-11 (checked: `5.1.2`, Nov 25, 2026, MIT) | Fast TS-native unit/integration tests on Windows. |
| ESLint + `typescript-eslint` | Exact releases ≤ 2026-12-11 (MIT; ESLint 9/10 compatible with `typescript-eslint` 8.x) | Strict linting with full TS AST support. |
| Prettier | Exact `3.10.2` (Dec 3, 2026, MIT) | Avoids `3.10.3` (< 14 days old). |

*At Task 2, exact npm versions and publish dates (≤ 2026-12-11) plus `pnpm audit` advisories will be checked against the live npm registry and recorded verbatim in `DECISIONS.md`.*

---

## C. FILES

### Root repository & tooling
- `.gitignore` — ignore `node_modules`, `dist`, logs, `.env*`, `*.db*`, `vault.json`, coverage, OS junk.
- `.editorconfig` — UTF-8, LF line endings, 2-space indent.
- `.nvmrc` — `26` (Active LTS).
- `package.json` — root workspace config, `packageManager` pinned to `pnpm@11.8.0`, `engines`, scripts: `dev`, `build`, `test`, `lint`, `typecheck`, `format:check`.
- `pnpm-workspace.yaml` — `packages/*`, `apps/*`.
- `tsconfig.base.json` — strict shared TS config (`strict`, `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`, ESM/NodeNext or Bundler noted cleanly).
- `eslint.config.mjs` — flat ESLint config using `typescript-eslint`.
- `.prettierrc.json` & `.prettierignore` — minimal consistent formatting.
- `vitest.config.ts` — root Vitest workspace/project runner.
- `.github/workflows/ci.yml` — Windows CI: install (`--frozen-lockfile`), `typecheck`, `lint`, `test`, `build`.
- `PROGRESS.md` — live status tracker using Master Plan §9.1 template.
- `DECISIONS.md` — Change Requests (`CR-001`..`CR-004` for user decisions above) + Technology Checks using §9.2 template.

### `packages/shared` (contracts + helpers)
- `packages/shared/package.json` — `@athanga/shared`, exports `.` and `./helpers`.
- `packages/shared/tsconfig.json` — extends `../../tsconfig.base.json`.
- `packages/shared/src/index.ts` — public barrel export.
- `packages/shared/src/contracts/ids.ts` — `newId()`, `nowIso()`, UUID & ISO UTC schemas.
- `packages/shared/src/contracts/errors.ts` — `ERROR_CODES` (Part 5.6 minus `LICENSE_INVALID`), `AppErrorPayload` schema.
- `packages/shared/src/contracts/protocol.ts` — `hello`, `request`, `response`, `cancel`, `event`, `PROTOCOL_VERSION`.
- `packages/shared/src/contracts/events.ts` — stream names & patterns (Part 5.4 minus `license`), gateway events (Part 5.8).
- `packages/shared/src/contracts/tools.ts` — `ToolDefinition` (JSON Schema input), `ToolRisk`, `ToolSource`, `ToolResult` (`untrusted: boolean`).
- `packages/shared/src/contracts/catalog.ts` — `ModelCatalogEntry` (Part 5.7), task classes & quality floors.
- `packages/shared/src/contracts/config.ts` — `.athanga/config.json` v1 schema (`version: 1`; models, scopes, limits only).
- `packages/shared/src/contracts/control.ts` — Main↔Core control channel messages (Part 5.9).
- `packages/shared/src/contracts/namespaces.ts` — method namespace registry constants (Part 5.3 minus `license`).
- `packages/shared/src/helpers/redactor.ts` — `Redactor`: common key regex patterns + `registerSecret(value)` / `clearSecrets()` + `redact(input)` (strings & nested objects).
- `packages/shared/src/helpers/backoff.ts` — `backoff({ attempts, baseMs, maxMs, signal, waitFn? })` with abort support.
- `packages/shared/src/helpers/tokens.ts` — `estimateTokens(text, charsPerToken?)` + `TokenCounter` tracker (replace estimate with provider-reported actual count).
- `packages/shared/src/helpers/process.ts` — `ProcessManager`: `cleanEnv(allowList, baseEnv?)`, `spawn(cmd, args, opts)`, `killTree(pid)` (Windows: `taskkill /PID <pid> /T /F`; POSIX: negative PID process group), timeout + `AbortSignal`.
- `packages/shared/test/contracts.test.ts` — schema valid/invalid tests for all contracts.
- `packages/shared/test/redactor.test.ts` — planted fake key & regex pattern tests.
- `packages/shared/test/backoff.test.ts` — delay progression, attempt count, abort cancellation.
- `packages/shared/test/tokens.test.ts` — estimation and actual-count override.
- `packages/shared/test/process.test.ts` — real Windows child + grandchild tree kill, timeout, abort, `cleanEnv` filtering, path with spaces.

### `packages/fake-provider` (M27-A)
- `packages/fake-provider/package.json` — `@athanga/fake-provider` (private dev package, zero runtime deps).
- `packages/fake-provider/tsconfig.json` — extends `../../tsconfig.base.json`.
- `packages/fake-provider/src/index.ts` — local `node:http` OpenAI-compatible SSE server with programmable modes:
  - `ok` (streaming text chunks + usage + `[DONE]`)
  - `rate_limit_429` (returns 429 + `Retry-After` header)
  - `silent` (accepts connection, sends no bytes)
  - `cut_mid_stream` (streams partial chunks, then destroys socket)
  - `broken_tool_call` (returns malformed JSON tool-call arguments)
  - `bad_key_401` (returns 401 auth error)
  - request recorder (`requests[]`) so later router tests can inspect attempts/headers/bodies
- `packages/fake-provider/test/fake-provider.test.ts` — verifies every mode over real loopback HTTP on an ephemeral port (`127.0.0.1:0`).

---

## D. TASK LIST

1. **Initialize Git & create tracking docs** *(small)*
   - What: `git init -b main`, add remote `origin https://github.com/Nadarisgetae/Athanga`, create branch `wp-00-foundations`, `.gitignore`, `.editorconfig`, `.nvmrc`, `PROGRESS.md`, `DECISIONS.md` (recording `CR-001` Athanga name, `CR-002` 3 retries on daily limit, `CR-003` AI chat titles yes, `CR-004` no paywall/no M24).
   - Files: `.gitignore`, `.editorconfig`, `.nvmrc`, `PROGRESS.md`, `DECISIONS.md`.
   - Verify: `git status`, `git branch`, files readable.

2. **Scaffold pnpm workspace, tooling & verify exact pinned versions** *(medium)*
   - What: Query live registry dates/versions (≤ 2026-12-11) & advisories; record in `DECISIONS.md`; create root `package.json`, `pnpm-workspace.yaml`, `tsconfig.base.json`, `eslint.config.mjs`, `.prettierrc.json`, `.prettierignore`, `vitest.config.ts`, and empty package manifests for `packages/shared` and `packages/fake-provider`; run `pnpm install` and `pnpm audit`.
   - Files: root config files + `packages/*/package.json` + `pnpm-lock.yaml` + `DECISIONS.md`.
   - Verify: `pnpm install` exits 0; no critical/high advisories; versions pinned exact (no `^`/`~`).

3. **Build shared contracts in `packages/shared/src/contracts/`** *(medium)*
   - What: Implement `ids`, `errors`, `protocol`, `events`, `tools`, `catalog`, `config`, `control`, `namespaces`, and exports.
   - Files: `packages/shared/src/contracts/*.ts`, `packages/shared/src/index.ts`, `packages/shared/test/contracts.test.ts`.
   - Verify: `pnpm typecheck`, `pnpm lint`, `pnpm test` pass (covering valid & invalid inputs for every schema).

4. **Build `Redactor`, `backoff`, and `tokens` helpers** *(small)*
   - What: Implement the three pure helpers with minimal, clean APIs and unit tests.
   - Files: `packages/shared/src/helpers/{redactor,backoff,tokens}.ts`, matching tests.
   - Verify: `pnpm test` passes (planted fake keys redacted from strings/objects/errors; backoff cancels cleanly on `AbortSignal`; token estimate overridden by real counts).

5. **Build `ProcessManager` helper** *(medium)*
   - What: Implement `cleanEnv`, `spawn`, `killTree`, timeout, and `AbortSignal` handling; test real grandchild process termination on Windows and a path with spaces.
   - Files: `packages/shared/src/helpers/process.ts`, `packages/shared/test/process.test.ts`.
   - Verify: `pnpm test` passes on Windows with zero leftover child PIDs.

6. **Build `packages/fake-provider` (M27-A)** *(medium)*
   - What: Zero-dep `node:http` OpenAI-compatible streaming server with all 6 modes + request recorder + test suite.
   - Files: `packages/fake-provider/src/index.ts`, `packages/fake-provider/test/fake-provider.test.ts`.
   - Verify: `pnpm test` passes for every mode (`ok`, `rate_limit_429`, `silent`, `cut_mid_stream`, `broken_tool_call`, `bad_key_401`).

7. **Add Windows GitHub Actions CI & run full build check** *(small)*
   - What: Create `.github/workflows/ci.yml` running Node 26 LTS, pnpm 11.8.0, `pnpm install --frozen-lockfile`, `typecheck`, `lint`, `format:check`, `test`, `build`. Run the same checks locally.
   - Files: `.github/workflows/ci.yml`, `PROGRESS.md`.
   - Verify: `pnpm build`, `pnpm typecheck`, `pnpm lint`, `pnpm format:check`, and `pnpm test` all pass locally. *(GitHub Actions runs once user pushes.)*

---

## E. INTERFACES

All match Master Plan Part 5, with the approved Change Requests:
- **Error codes (`CR-004`):** Part 5.6 list **without** `LICENSE_INVALID`.
- **Event streams (`CR-004`):** Part 5.4 list **without** `license` (`system`, `thread:<id>`, `run:<id>`, `agents`, `approvals`, `terminal:<id>`, `mcp`).
- **Namespaces (`CR-004`):** Part 5.3 list **without** `license`.
- **Protocol messages:** `hello`, `request`, `response`, `cancel`, `event` (Part 5.5).
- **Gateway events:** `start`, `text`, `toolCall`, `usage`, `retry {attempt, max, reason}`, `reset`, `switched {from, to}`, `done`, `error` (Part 5.8).
- **Control channel:** `paths`, `ready`, `encrypt`, `decrypt`, `folderGrant`, `openExternal`, `activeRuns`, `shutdown` (Part 5.9).
- **Config v1:** `.athanga/config.json` with `version: 1`, allowing overrides **only** for `models`, `scopes`, and `limits` (`maxParallelRuns` default `2`). Strict Zod object (`.strict()` or explicit strip/reject check) so keys/permissions cannot sneak in.
- **Model catalog entry:** Part 5.7 shape (`provider`, `model`, `name`, `contextTokens`, `maxOutputTokens`, `tools`, `parallelTools`, `vision`, `json`, `fim`, `quality`, `speed`, `tokenizer`, `limits`, `purposes`, `source`).
- **ToolDefinition:** JSON Schema `inputSchema`, `risk` (`read | write | execute | network`), `source` (`builtin | mcp | plugin`), `ToolResult` with `untrusted: boolean`.

---

## F. TESTS

- **Contract tests (`contracts.test.ts`):** valid/invalid payloads for every message type, error code, event stream, catalog entry, `config.json` (confirming disallowed keys like `permissions` or `apiKey` are rejected), control channel message, and ID/timestamp helpers.
- **Helper tests:**
  - `redactor.test.ts`: registered secret values, regex patterns (e.g., `sk-...`, `AIza...`, `gsk_...`, Bearer tokens), nested objects, circular-safe handling.
  - `backoff.test.ts`: exact delay progression (fake timers), stops after max attempts, immediate abort on `AbortSignal`.
  - `tokens.test.ts`: estimate scales with text length & `charsPerToken`; real provider count overrides estimate cleanly.
  - `process.test.ts`: `cleanEnv` excludes unrequested env vars (e.g., fake `SECRET_API_KEY`); spawning a Node script that spawns a grandchild and killing/cancelling/timing out terminates **both** PIDs on Windows; works with a temp directory containing spaces.
- **Fake provider tests (`fake-provider.test.ts`):** real loopback HTTP tests covering `ok`, `rate_limit_429` (with `Retry-After`), `silent` (client abort closes cleanly), `cut_mid_stream`, `broken_tool_call`, `bad_key_401`, and recorded request inspection.

---

## G. SECURITY CHECKS

- Rule 3.2 #3/#4: `Redactor` tested with planted fake secrets so they never leak in strings/objects.
- Rule 3.2 #7: `.athanga/config.json` schema rejects permission/secret fields (only `models`, `scopes`, `limits`).
- Rule 3.2 #8: `ProcessManager.cleanEnv()` uses an explicit allowlist so parent secrets are never passed to child processes by default; `killTree` prevents orphaned processes on Windows.
- Rule 3.5: `.gitignore` blocks `.env*`, `*.db*`, `vault.json`, logs, `node_modules`, `dist`.
- Rule 2.8: Exact version pinning (no `^`/`~`), publish date ≤ 2026-12-11, license check, and `pnpm audit`.
- Rule 3.6: Zero real API keys, zero external network calls in tests (`fake-provider` binds strictly to `127.0.0.1`).

---

## H. DEFINITION OF DONE

- [ ] Fresh clone builds and tests with two commands (`pnpm install`, `pnpm test`).
- [ ] `typecheck`, `lint`, `format:check`, `test`, and `build` pass on Windows.
- [ ] Windows GitHub Actions workflow created (runs on GitHub once pushed; noted clearly if not yet pushed).
- [ ] All shared types compile and have tests.
- [ ] `Redactor`, `backoff`, `tokens`, and `ProcessManager` (including real tree kill on Windows) are tested.
- [ ] `fake-provider` produces every listed failure mode.
- [ ] Product name `Athanga` and Change Requests `CR-001`–`CR-004` recorded in `DECISIONS.md`; `PROGRESS.md` exists.
- [ ] Universal DoD items (§2.9) checked, Completion Report presented, repo tagged `wp-00-done`.

---

## I. HOW YOU CAN TRY IT

After Gate 2 and build complete, run in PowerShell from `c:\Athanga`:

```powershell
pnpm install
pnpm typecheck
pnpm lint
pnpm test
pnpm build
```

Expected: all five commands exit with code `0` and show passing tests for `@athanga/shared` and `@athanga/fake-provider`. (No app window yet — that starts in `WP-01`.)

---

## J. RISKS AND OPEN POINTS

1. **Node `v25.1.0` locally vs Node `26` LTS in CI:** Pure JS/TS in `WP-00` works on both, though upgrading locally to Node 26 LTS before `WP-03` (`better-sqlite3`) is recommended.
2. **Windows `taskkill` timing:** Occasionally `taskkill` exits slightly after child handles close; the test will poll briefly for PID exit with a tight deadline rather than sleeping blindly.
3. **CI verification:** Because you push after a module or phase completes, GitHub Actions will be verified right after your first push — local runs verify the exact same commands first.
4. **Master Plan file updates:** `DOCS/ATHANG_MASTER_PLAN.md` still contains pre-decision wording (`Athang`, `M24`, skip-retry-on-daily-limit, AI titles off). Per §0.5, I will record those differences as Change Requests in `DECISIONS.md` rather than silently rewriting the master plan.

---

## K. REQUEST (Gate 2)

Do you approve this plan (`DOCS/plans/WP-00-foundations.md`), or what would you like changed?
