# IMPLEMENTATION PLAN: WP-10 · M13-A Environments: Direct, Git service, files

Status: **Awaiting Gate 2 approval**
Branch: `wp-10-env-git-files` (to be created from `main` at `474387c`)
Date: 2026-12-28

---

## A. GOAL AND SCOPE

**Goal:** Build the single safe execution and file layer (`M13-A`) that all upcoming tools (`WP-11`), terminal (`WP-14`), IDE (`WP-21`), and agents (`WP-16+`) share.

**Included:**
- `Environment` interface (`root`, `exec`, `files`, `openShell`, `diff`, `dispose`, F-19).
- **Direct** backend executing commands via `@athanga/shared/process` (`spawnManaged` with `cleanEnv`, timeout, abort, `killTree`).
- Single safe `FileAccess` object (`read`, `write`, `list`, `stat`, `delete`, F-32) with **one** real-path containment check refusing anything outside `root` (`PATH_OUTSIDE_PROJECT`), including symlinks and `..`, plus **2 MB** read warning/limit and **binary-file refusal**.
- Single `GitService` (F-04) detecting installed `git` at startup (returning clear `ENV_UNAVAILABLE` if missing) with safe argument-array wrappers for `status`, `diff`, `log`, `init`, `add`, `commit`, plus `worktreeAdd` / `worktreeRemove` / `worktreeList` helpers ready for WP-16.
- Single `FileWatcher` (F-29) using Node's built-in recursive `fs.watch`, ignoring `.git` and `node_modules`, with debounced subscriptions.
- Policy stub returning `'direct'` by default (full policy arrives in WP-16).
- Folder-grant enforcement (F-02): environments can only be opened for a root present in `ControlChannel.hasFolderGrant(path)` or saved in `projects` in `athanga.db`.
- `EnvService` (`env.*`) and `GitServiceRpc` (`git.*`) registered on `CoreHost`.
- Comprehensive tests on Windows (including paths with spaces, symlink escapes, killed process leaving no orphans, missing git message, watcher ignoring `node_modules`, folder-grant refusal) + runnable demo script `packages/core/scripts/demo-env.mjs`.

**Explicitly NOT included:**
- Git worktree environments, checkpoint snapshots, or Docker containers (`WP-16 · M13-B`).
- Interactive PTY shell (`node-pty` arrives in `WP-14 · M14`); `openShell()` is declared on `Environment` and throws `ENV_UNAVAILABLE` until WP-14.
- Built-in AI tools (`Read`, `Write`, `Edit`, `Glob`, `Grep`, `Bash`, `Git`, `WebFetch`) — those arrive in `WP-11 · M8`.
- Any new npm dependencies.

---

## B. DECISIONS MADE

- **Git verified installed:** `git version 2.49.0.windows.1`.
- **Large / binary file limits (Gate 1 #2):**
  - Default max text read: **2 MB** (`2 * 1024 * 1024` bytes); files larger than 2 MB return `truncated: true, warning: '...'` (or reject cleanly when strict).
  - Binary detection: scan first 8 KB for null byte (`0x00`); refuse text read with `INVALID_PARAMS` and a plain message (`"File appears to be binary and cannot be opened as text."`).
- **Watcher:** Built-in `fs.watch(..., { recursive: true })` with debounce (`100 ms`) and immediate ignore filter for `.git` and `node_modules`. Zero extra deps.
- **Path containment:** One helper `resolveInsideRoot(rootReal, relOrAbsPath)`:
  - Resolves existing targets via `realpathSync()`.
  - For not-yet-existing write targets, walks up to the nearest existing ancestor, resolves `realpathSync()`, verifies containment inside `rootReal`, then appends remaining path segments (preventing symlink-parent escapes).
  - On Windows, normalizes comparison with `.toLowerCase()` when checking drive letter/path prefix via `relative()`.
- **Dependencies:** Zero new npm packages.

---

## C. FILES

### Modified
| File | Purpose |
|---|---|
| `packages/core/src/host.ts` | Instantiate `EnvManager` + `EnvService` (`env.*`) and `GitRpcService` (`git.*`) with folder-grant check (`ControlChannel` + `projects` table). |
| `packages/core/src/index.ts` | Export `./env/index.js` and `./services/env.js`. |
| `PROGRESS.md` | Track task progress and close WP-10. |

### Created
| File | Purpose |
|---|---|
| `packages/core/src/env/types.ts` | `Environment`, `FileAccess`, `FileStat`, `FileEntry`, `FileReadResult`, `ExecOptions`, `GitStatusResult`, `FileChangeEvent`, `EnvironmentPolicy`. |
| `packages/core/src/env/files.ts` | `resolveInsideRoot()` (single path-check owner, F-32) + `SafeFileAccess` (`read`, `write`, `list`, `stat`, `delete`, 2 MB & binary checks). |
| `packages/core/src/env/git.ts` | `GitService` (F-04): startup detection (`ENV_UNAVAILABLE` if missing), `status`, `diff`, `log`, `init`, `add`, `commit`, `worktreeAdd`, `worktreeRemove`, `worktreeList`. |
| `packages/core/src/env/watcher.ts` | `FileWatcher` (F-29): debounced `fs.watch` ignoring `.git` and `node_modules`. |
| `packages/core/src/env/direct.ts` | `DirectEnvironment` implementing `Environment` via `spawnManaged`, `SafeFileAccess`, `GitService`. |
| `packages/core/src/env/manager.ts` | `EnvManager` enforcing folder grants (F-02) + default `'direct'` policy stub. |
| `packages/core/src/env/index.ts` | Re-exports. |
| `packages/core/src/services/env.ts` | `EnvService` (`env.*`) and `GitRpcService` (`git.*`) RPC registrations. |
| `packages/core/test/env.test.ts` | Windows-safe tests: paths with spaces, symlink/`..` refusal, binary & >2 MB handling, cancel kills process tree, git operations + missing-git error, watcher ignores `node_modules`, folder-grant enforcement. |
| `packages/core/scripts/demo-env.mjs` | Runnable demo script exercising list, write, read, `git status`, and outside-project refusal. |

---

## D. TASK LIST

1. **Task 1 — `env/types.ts` + `env/files.ts` (single safe path check) (small–medium)**
   - Create `types.ts` and `files.ts` (`resolveInsideRoot`, `SafeFileAccess` with 2 MB cap & binary check).
   - Commit.

2. **Task 2 — `GitService` + `FileWatcher` (medium)**
   - Create `git.ts` (using `spawnManaged` argument arrays + missing-git detection) and `watcher.ts` (debounced recursive watch ignoring `.git`/`node_modules`).
   - Commit.

3. **Task 3 — `DirectEnvironment` + `EnvManager` + `env.*`/`git.*` RPCs + `CoreHost` wiring (medium)**
   - Create `direct.ts`, `manager.ts`, `env/index.ts`, and `services/env.ts`.
   - Wire into `host.ts` and `packages/core/src/index.ts` (folder grant check via `ControlChannel.hasFolderGrant` + `projects` table).
   - Commit.

4. **Task 4 — Tests (`env.test.ts`) + demo script (`demo-env.mjs`) + verification & close (medium)**
   - Write `packages/core/test/env.test.ts` and `packages/core/scripts/demo-env.mjs`.
   - Run Prettier (touched files), `pnpm typecheck`, `pnpm lint`, `pnpm build`, `pnpm test`, `node packages/core/scripts/demo-env.mjs`, and `pnpm --filter @athanga/desktop smoke`.
   - Update `PROGRESS.md`, commit, tag `wp-10-done`, present Completion Report.

---

## E. INTERFACES

### RPC Methods
**Namespace `env` (owner `M13`):**
- `env.policy`: `{ root }` → `{ kind: 'direct' }`
- `env.listFiles`: `{ root, dir?, maxDepth? }` → `{ entries }`
- `env.readFile`: `{ root, path }` → `{ content, bytes, truncated, warning? }`
- `env.writeFile`: `{ root, path, content }` → `{ ok: true, bytes }`
- `env.stat`: `{ root, path }` → `{ stat }`
- `env.deleteFile`: `{ root, path }` → `{ ok: true }`
- `env.diff`: `{ root }` → `{ diff }`

**Namespace `git` (owner `M13`):**
- `git.check`: `{}` → `{ available, version?, error? }`
- `git.status`: `{ root }` → `{ branch, clean, entries }`
- `git.diff`: `{ root, staged?, path? }` → `{ diff }`
- `git.log`: `{ root, limit? }` → `{ commits }`
- `git.init`: `{ root }` → `{ ok: true }`
- `git.add`: `{ root, paths }` → `{ ok: true }`
- `git.commit`: `{ root, message }` → `{ exitCode, output }`

---

## F. TESTS

- Windows paths with spaces work for `read`, `write`, `list`, `exec`, and `git status`.
- `../outside.txt`, absolute outside path, and escaping symlink all throw `PATH_OUTSIDE_PROJECT` (on both `read` and `write`).
- Binary file (null bytes) refused with plain message; >2 MB file returns truncated content with warning.
- Cancelled command via `DirectEnvironment.exec()` terminates cleanly with `aborted: true` and leaves no running process.
- `GitService` runs `init`, `add`, `commit`, `status`, `diff`, `log` in temp repo; simulated missing binary reports `ENV_UNAVAILABLE`.
- `FileWatcher` emits events for normal files and ignores `.git/` and `node_modules/`.
- `EnvManager` refuses any root without a `folderGrant` or `projects` DB row (`PERMISSION_DENIED`).
- `env.*` and `git.*` RPCs respect folder-grant checks through `CoreHost`.

---

## G. SECURITY CHECKS

- **Rule 6 (path containment):** Single `resolveInsideRoot()` checks real paths (including symlinks and non-existent write targets).
- **Rule 9 (folder grants, F-02):** Core rejects ungranted roots with `PERMISSION_DENIED`.
- **Rule 8 (clean env & no shell injection):** `GitService` spawns `git` directly with `shell: false` and explicit argument arrays via `spawnManaged(cleanEnv)`.
- **No Electron imports** inside `packages/core`.

---

## H. DEFINITION OF DONE

- [ ] Reads, writes, and commands work through the `Environment` interface.
- [ ] Outside-project paths (including symlinks) are refused with `PATH_OUTSIDE_PROJECT`.
- [ ] No process remains after cancel.
- [ ] `GitService` and `FileWatcher` tested (including missing-git message and ignoring `node_modules`).
- [ ] Folder grants enforced (F-02).
- [ ] Typecheck, lint, build, all tests, demo script, and Electron smoke pass.
- [ ] `PROGRESS.md` updated and repo tagged `wp-10-done`.

---

## I. HOW YOU CAN TRY IT (PowerShell)

```powershell
node packages/core/scripts/demo-env.mjs
pnpm test packages/core/test/env.test.ts
```
Expected: lists files in a temp folder with spaces in its name, writes/reads a file, runs `git status`, confirms outside-project read fails with `PATH_OUTSIDE_PROJECT`, and passes all `env.test.ts` checks.

---

## J. RISKS AND OPEN POINTS

- **Windows symlink creation:** tests gracefully detect if Windows Developer Mode/admin is unavailable and skip only symlink creation while still testing `..` and absolute outside-path refusal.
- **`openShell()` stub:** throws `ENV_UNAVAILABLE` until `node-pty` arrives in `WP-14`.

---

## K. REQUEST

**Do you approve this plan, or what do you want changed?**
