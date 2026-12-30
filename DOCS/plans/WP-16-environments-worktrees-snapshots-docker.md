# IMPLEMENTATION PLAN: WP-16 · M13-B Environments: worktrees, snapshots, Docker

Date: 2026-12-29  
Status: **DONE (implemented & verified on `wp-16-environments`; Docker marked `built, not verified on real Docker`)**  
Branch (once approved): `wp-16-environments`  
Follows: `DOCS/ATHANG_MASTER_PLAN.md` (§2.4, WP-16, M13-B, F-03, F-04, F-19, F-26, F-36, F-44) and `SKILLS FOR CODING/ANDREJ`

---

## Change Request decisions (proposed — confirm at Gate 2)

### `CR-010` · Tightened `CR-008` ("Allow everything" guardrails)
**My recommendation: `CONFIRM` keeping `CR-008` with tightened guardrails** *(say `REVOKE CR-008` at Gate 2 if you prefer Docker-only instead)*.  
If confirmed, `CR-010` tightens `CR-008` with every condition you specified:
- Default **OFF**
- Stored **per project** (`permissions.allowEverything.<projectId>`), never global
- **Never allowed in untrusted projects** (Core rejects enabling it when `project.trust !== 'trusted'`)
- **Visible banner** in the app while enabled for the active project
- **Snapshot taken before every step** while enabled (hook ready for `WP-17`)
- Explicit **`deny` rules still win**
- **Audit log kept** for every action
- **Taint rule still asks** (removes `overrideTaint` bypass whenever tainted!)

### `CR-011` · Migration 7: `worktrees` and `snapshots` tables
Per Condition #10, storing worktree and snapshot metadata in SQLite adds two new tables owned by `M13` (`Migration 7`), so records survive restarts, link to `project_id` for `F-36` cleanup, and support startup leftover checks:
- **`worktrees`** (`id`, `project_id`, `branch_name`, `base_branch`, `root_path`, `status`, `include_uncommitted`, `include_ignored`, `created_at`, `updated_at`)
- **`snapshots`** (`id`, `project_id`, `env_root`, `store_path`, `commit_hash`, `label`, `kind`, `file_count`, `total_bytes`, `skipped_count`, `created_at`)

---

## A. Goal and Scope

**Included (`M13-B`):**
1. **Worktree backend (`WorktreeEnvironment` via `GitService`):** Isolated git worktrees under `<dataDir>/worktrees/<projectId>/<id>/` on branch `athanga/<id>`, recording `base_branch`. Excludes uncommitted & ignored files by default (opt-in flags). Handles non-git and empty-repo cleanly. Merge refuses on dirty target folder, reports conflicts, never auto-resolves. Discard cleans up folder + branch + DB row with confirmation.
2. **Snapshot service (`SnapshotService` via isolated shadow `GitService`):** One shadow git store per environment root under `<dataDir>/snapshots/<sha256(root).slice(0,16)>/`, with in-process mutex lock, retention (default 50), and disk-use figure. No `autocrlf`, ignores global/system git config & hooks, `core.longpaths=true`. Per-file **5 MB** & total **100 MB** caps, skips heavy folders even if unignored, reuses WP-07 `isSecretFileName` deny list. Preview lists `willOverwrite` / `willDelete` / `willRestore` + ignored/outside-folder warning. Rollback automatically takes a **pre-rollback snapshot** first.
3. **Docker backend (`DockerEnvironment`):** Detects `docker` CLI (currently **not installed** locally → returns `ENV_UNAVAILABLE`). Mounts **worktree copy** (git) or **isolated workspace copy** (non-git) at `/workspace` — never the real folder directly. Default pinned image **`node:26.0.0-bookworm-slim`** (rejects `:latest` / untagged). Hardened flags: `--rm`, `--label athanga.managed=1`, unique name `athanga-run-<shortId>`, `--network=none`, `--cap-drop=ALL`, `--security-opt=no-new-privileges`, `--user=1000:1000`, `--pids-limit=256`, `--memory=2g`, `--cpus=2`, `--read-only` root with `/tmp` tmpfs. Cancel kills container by name (`docker kill`); startup removes leftovers by label. Network & image pull both require explicit M12 `ask` approval.
4. **Policy engine (`EnvironmentPolicyEngine`):** Default matrix (`small_edit`/`ide` → `direct`, trusted `agent`+git → `worktree`, trusted `agent`+non-git → `direct`, `untrusted`/`unattended` → `docker`). If Docker is unavailable for an untrusted/unattended run, returns `requiresConfirmation: true` with plain warning that a **worktree is NOT a sandbox**.
5. **Screen-only RPCs (`projectId`, never raw path from screen):** `env.worktree.*`, `env.snapshot.*`, `env.docker.*`, `env.policy.select`, `env.cleanupProject`. **`merge`, `discard`, and `rollback` are NOT registered in `ToolRegistry` (AI cannot call them).**
6. **Startup leftover check & `F-36` cleanup listing** for projects.
7. **Tightened `CR-008` (`CR-010`)** in `PermissionGuard` + visible banner in `App.tsx` if confirmed.
8. **Comprehensive tests** (incl. fake Docker runner verifying CLI flags, kill-by-name, and leftover cleanup) + **`demo-worktree-snapshot.mjs`**.

**Explicitly NOT included (deferred):**
- Running live Docker container tests on this PC → deferred until Docker Desktop/WSL2 is installed (explicitly marked **"built, not verified on real Docker"** in the Completion Report!).
- Interactive PTY `openShell` backed by `node-pty` → **`WP-21` (`M14`)** (Docker still provides `execShellArgs()` helper for `docker exec -it`).
- Full project creation/deletion UI calling `cleanupProject` → **`WP-28` (`M22`)**.
- Migrating existing WP-10 `env.readFile`/`env.writeFile` raw-`root` methods to `projectId` → flagged as follow-up to avoid breaking existing WP-10 callers/tests; all **new** WP-16 `env.*` methods accept **`projectId` only**.

---

## B. Decisions Made (all 15 Gate 1 conditions + Q1/Q2)

| # | Decision | Detail |
|---|---|---|
| 1 | **`CR-008` (`CR-010`)** | **Recommend `CONFIRM` with tightened guardrails** (default OFF, per project, refused on untrusted projects, visible banner while on, snapshot before every step hook, `deny` wins, audit log kept, **taint always asks**). User may `CONFIRM` or `REVOKE` at Gate 2. |
| 2 | **Docker mount & non-git projects** | Git project → mounts isolated **worktree** (`<dataDir>/worktrees/<projectId>/<id>/`) at `/workspace`; review via `git diff`, apply via explicit `merge`/`discard`. Non-git project → mounts isolated **workspace copy** (`<dataDir>/docker-workspaces/<projectId>/<id>/`, applying snapshot caps/skips) at `/workspace`; review via snapshot diff against baseline, discard removes copy. Never mounts the user's real project root directly. |
| 3 | **Cancel, auto-remove, labels, cleanup** | Container named `athanga-run-<shortId>`, `--rm`, `--label athanga.managed=1 --label athanga.projectId=<id> --label athanga.envId=<id>`. Abort/timeout calls `docker kill <name>`. Startup queries `docker ps -a --filter label=athanga.managed=1` and runs `docker rm -f` on leftovers (only when Docker is available). |
| 4 | **Pinned image + network/pull approval** | Default **`node:26.0.0-bookworm-slim`** (verified on Docker Hub). Validator rejects `:latest` and untagged images (requires `:<version>` or `@sha256:<hex>`). User selects image via `settings` key `env.docker.image`. Enabling network (`npm install`) or pulling a missing image triggers explicit M12 `ask` (`riskTier: 'network'`, showing exact image tag or purpose). |
| 5 | **Hardening & Windows mount path** | `--cap-drop=ALL`, `--security-opt=no-new-privileges`, `--user=1000:1000`, `--pids-limit=256`, `--memory=2g`, `--cpus=2`, `--read-only`, `--tmpfs=/tmp:rw,noexec,nosuid,size=256m`. Mount path validated: exists, absolute, `realpathSync`, no control chars/newlines/weird colons, normalized safely (`shell: false`). |
| 6 | **Shadow git isolation** | Passes `GIT_DIR=<store>`, `GIT_WORK_TREE=<root>`, `GIT_CONFIG_NOSYSTEM=1`, `GIT_CONFIG_GLOBAL=<NUL or /dev/null>`, `-c core.autocrlf=false`, `-c core.safecrlf=false`, `-c core.hooksPath=<empty>`, `-c core.longpaths=true`, `-c core.quotepath=false`. Tested for CRLF, binary bytes, and spaces in filenames. |
| 7 | **Snapshot caps & deny list** | Per-file cap **5 MB** (`skippedLarge`), total cap **100 MB** (`totalCapReached`). Always skips heavy folders even if not ignored: `.git`, `node_modules`, `dist`, `out`, `build`, `.next`, `.venv`, `venv`, `__pycache__`, `target`, `.cache`. Always skips secret-looking files using WP-07's **`isSecretFileName(relPath)`** (`skippedSecrets`). Preview warns ignored/skipped/secret files are not covered and external effects cannot be undone. |
| 8 | **Undoable rollback & preview** | `previewRollback(id)` lists `willOverwrite`, `willDelete`, `willRestore`, plus coverage notice. `rollback(id)` requires `confirm: true` and **automatically takes a `pre-rollback` snapshot first** before restoring files. |
| 9 | **Per-root store, lock, retention, disk use** | Store at `<dataDir>/snapshots/<sha256(normRoot).slice(0,16)>/`. Per-store async mutex lock serializes all operations. Retention keeps latest **50** snapshots (pruning oldest). Computes and returns `diskUseBytes`. |
| 10 | **DB tables (`CR-011`) + startup check** | Migration 7 adds `worktrees` and `snapshots`. Startup checks DB rows against disk, marks missing folders `'missing'`, and lists orphaned folders under `<dataDir>/worktrees/` without silently deleting user data. |
| 11 | **Worktree edge cases** | Non-git → `ENV_UNAVAILABLE`. Empty repo (0 commits) → `INVALID_PARAMS`. Records `base_branch` and `branch_name` (`athanga/<id>`). `merge` checks target folder is clean (refuses if dirty), runs `git merge --no-ff` into `base_branch`, reports conflict files & **never auto-resolves**. |
| 12 | **Screen-only & `projectId`-only** | `merge`, `discard`, `rollback` are RPC actions requiring `confirm: true` — **never** added to `ToolRegistry`. All new WP-16 `env.*` RPCs take **`projectId`**, never a raw path. |
| 13 | **Policy fallback warning** | Missing Docker on `untrusted`/`unattended` run returns `requiresConfirmation: true` with plain warning: *"Docker is not available. A git worktree is NOT a security sandbox — commands can still reach files and network on your computer."* |
| 14 | **Honest Docker verification** | Completion Report will explicitly state Docker backend is **`built, not verified on real Docker`** until Docker Desktop/WSL2 is installed and tested live. |
| 15 | **Q1 / Q2 answers** | Q1: Docker optional now (install before `WP-17`). Q2: exclude uncommitted & ignored files by default with opt-in flags. |

---

## C. Files

**To update (docs & migrations):**
- `DECISIONS.md` — add `CR-010` (tightened `CR-008`, pending Gate 2 confirm/revoke) and `CR-011` (Migration 7 `worktrees` & `snapshots`).
- `PROGRESS.md` — track WP-16 & close.
- `packages/core/src/db/migrations.ts` — Migration 7 (`worktrees`, `snapshots`).

**To create (`packages/core/src/env/`):**
- `packages/core/src/env/repositories.ts` — `WorktreesRepo` & `SnapshotsRepo` SQLite CRUD.
- `packages/core/src/env/worktree.ts` — `WorktreeManager` & `WorktreeEnvironment` (create, list, diff, merge w/ dirty check & conflict report, discard, startup leftover check, non-git & empty-repo handling).
- `packages/core/src/env/snapshot.ts` — `SnapshotService` (shadow git store, mutex lock, caps, heavy-folder skip, `isSecretFileName`, CRLF/binary/spaces fidelity, `previewRollback`, `rollback` w/ pre-rollback snapshot, retention 50, `diskUseBytes`, non-git baseline copy).
- `packages/core/src/env/docker.ts` — `DockerBackend` & `DockerEnvironment` (runner interface for testing, `validateDockerImage`, `validateWindowsMountPath`, hardened args, `--rm`/labels/name, `docker kill`, startup leftover cleanup, M12 `ask` hooks for network & image pull).
- `packages/core/src/env/policy.ts` — `EnvironmentPolicyEngine` (matrix, override, untrusted-missing-Docker confirmation warning).

**To modify (minimal surgical edits):**
- `packages/core/src/env/git.ts` — add `runWithEnv` helper (supports shadow git env/flags with `shell: false`), `isGitRepo`, `hasCommits`, `currentBranch`, `isClean`, `worktreeAdd`, `worktreeRemove`, `worktreePrune`, `mergeNoFf`, `deleteBranch`, `diffBetween`.
- `packages/core/src/env/manager.ts` — wire `WorktreeManager`, `SnapshotService`, `DockerBackend`, `EnvironmentPolicyEngine`, startup leftover check, and `cleanupProject(projectId)`.
- `packages/core/src/env/index.ts` — export new modules.
- `packages/core/src/services/env.ts` — register WP-16 `projectId`-only RPCs (`env.worktree.*`, `env.snapshot.*`, `env.docker.*`, `env.policy.select`, `env.cleanupProject`).
- `packages/core/src/permissions/guard.ts` & `packages/core/src/permissions/types.ts` — if `CR-010` confirmed: per-project `allowEverything`, refuse untrusted project, taint always asks (never bypassed).
- `apps/desktop/src/renderer/src/App.tsx` — visible monochrome banner when per-project `Allow everything` is ON (if `CR-010` confirmed).
- `packages/core/src/host.ts` — pass `dataDir`, `opened.db`, `projectsLookupRepo`, `permissionGuard`, and call startup leftover check.
- `packages/core/test/db.test.ts` — update expected schema version `6 → 7`, assert `worktrees` & `snapshots`, bump synthetic upgrade test `7 → 8`.

**To create (tests & demo):**
- `packages/core/test/wp16-env.test.ts` — full suite covering all Condition #15 tests.
- `packages/core/scripts/demo-worktree-snapshot.mjs` — creates a worktree, edits a file, shows diff, discards it; takes a snapshot, edits/adds/deletes files, previews rollback, and rolls back byte-exact!

---

## D. Task List (build order)

1. **Task 1 — `CR-010` / `CR-011`, Migration 7, and repos** *(small)*  
   - Update `DECISIONS.md`; add Migration 7 in `migrations.ts`; create `env/repositories.ts`; update `test/db.test.ts`.  
   - Verify: `vitest run packages/core/test/db.test.ts`.
2. **Task 2 — Extend `GitService` + build `SnapshotService`** *(large)*  
   - Add `runWithEnv` + worktree/branch helpers to `env/git.ts`.  
   - Build `env/snapshot.ts` (isolated shadow git, mutex, caps, heavy skips, `isSecretFileName`, preview, pre-rollback snapshot, retention, disk use).  
   - Verify: unit tests (project `.git` untouched, CRLF/binary/spaces byte-exact, ignored/heavy/secret excluded, large-file notice, pre-rollback undo).
3. **Task 3 — Build `WorktreeManager` & `WorktreeEnvironment`** *(medium)*  
   - Create `env/worktree.ts` (create, diff, merge refusal on dirty & conflict report, discard cleanup, non-git & empty-repo refusals, startup leftover check).  
   - Verify: two worktrees editing same file, discard cleanup, dirty merge refusal, conflict reporting.
4. **Task 4 — Build `DockerBackend`, `DockerEnvironment`, and `EnvironmentPolicyEngine`** *(medium)*  
   - Create `env/docker.ts` (fakeable runner, pinned image validator, hardening flags, Windows mount path validation, `docker kill` on cancel, leftover cleanup, M12 `ask` for network & image pull).  
   - Create `env/policy.ts` (full matrix + untrusted-missing-Docker warning).  
   - Verify: fake Docker runner tests (flags, kill-by-name, leftover cleanup, missing Docker `ENV_UNAVAILABLE`, policy matrix).
5. **Task 5 — Wire `EnvManager`, `EnvService` (`projectId`-only RPCs), `CR-010` guardrails, and `CoreHost`** *(medium)*  
   - Wire all managers/repos in `env/manager.ts`, `services/env.ts`, `host.ts`; confirm `merge`/`discard`/`rollback` are NOT in `ToolRegistry`.  
   - Apply `CR-010` tightening in `PermissionGuard` + banner in `App.tsx` (if confirmed at Gate 2).
6. **Task 6 — Full tests, demo script, verification & close** *(medium)*  
   - Complete `packages/core/test/wp16-env.test.ts` and `packages/core/scripts/demo-worktree-snapshot.mjs`.  
   - Run Prettier, `typecheck`, `lint`, `build`, full Vitest (`--maxWorkers=4`), demo script, and Electron smoke test.  
   - Update `PROGRESS.md`, commit, tag `wp-16-done`, present §2.6 Completion Report (explicitly marking Docker **`built, not verified on real Docker`**).

---

## E. Interfaces (all new `env.*` take `projectId`, never a path!)

- `env.selectPolicy({ projectId, taskKind, unattended?, override?, dockerAvailable? })`
- `env.worktreeCreate({ projectId, label?, includeUncommitted?, includeIgnored? })`
- `env.worktreeList({ projectId })`
- `env.worktreeDiff({ projectId, worktreeId })`
- `env.worktreeMerge({ projectId, worktreeId, confirm: true })` *(screen-only)*
- `env.worktreeDiscard({ projectId, worktreeId, confirm: true })` *(screen-only)*
- `env.snapshotCreate({ projectId, worktreeId?, label? })`
- `env.snapshotList({ projectId, worktreeId? })`
- `env.snapshotPreviewRollback({ projectId, snapshotId, worktreeId? })`
- `env.snapshotRollback({ projectId, snapshotId, worktreeId?, confirm: true })` *(screen-only; auto-saves `pre-rollback` snapshot first)*
- `env.dockerCheck({ force? })`
- `env.cleanupProject({ projectId })` *(returns lists of worktrees, snapshots, and disk bytes — `F-36`)*

---

## F. Tests (`packages/core/test/wp16-env.test.ts` + `db.test.ts`)

1. Project's own `.git/` (`HEAD`, `git status`, `git log`, branches) completely unchanged after snapshots & rollback.
2. Byte-exact restore of edited, new, and deleted files including **CRLF**, **binary bytes**, and **spaces in filenames**.
3. Ignored files (`.gitignore`), heavy folders (`node_modules`, `dist`, etc.), and secret-looking files (`.env`, `.npmrc`, `*.pem`, `secrets.json`) NOT saved in snapshots.
4. Large file (> 5 MB) skipped with clear notice; total-size cap (100 MB) noticed.
5. Pre-rollback snapshot created automatically; preview lists `willOverwrite`, `willDelete`, `willRestore`.
6. Two separate worktrees edit the **same file** simultaneously without interfering.
7. Discard removes worktree folder, branch, and DB row cleanly.
8. Merge refuses on dirty target folder; merge conflict reports files and never auto-resolves; non-git & empty-repo refusals.
9. Docker (fake runner): pinned image rejects `:latest`/untagged; hardened flags (`--cap-drop=ALL`, `--security-opt=no-new-privileges`, `--user=1000:1000`, `--network=none`, `--rm`, `--label`, no home/keys/socket); cancel calls `docker kill <containerName>`; startup cleans leftovers by label; missing Docker returns `ENV_UNAVAILABLE`; network & image pull trigger M12 `ask`.
10. Full policy matrix (including untrusted + missing Docker returns `requiresConfirmation: true` with plain "worktree is not a sandbox" warning).
11. `merge`, `discard`, and `rollback` are NOT present in `ToolRegistry`.
12. `CR-010` guardrails (if confirmed): refuses untrusted project, taint always asks even when allow-everything is on, `deny` wins, audit logged.

---

## G. Security Checks (§3.2)

- All new `env.*` RPCs accept `projectId` only (never raw paths).
- `merge`, `discard`, `rollback` are screen-only actions with `confirm: true`, never AI tools.
- Docker mounts isolated copy only (no home, no keys, no Docker socket), `--cap-drop=ALL`, `--security-opt=no-new-privileges`, non-root `1000:1000`, `--network=none` default, pinned image tag only.
- Network access & image pull require M12 `ask`.
- Shadow git ignores system/global config & hooks; secret deny list matches WP-07.
- Missing Docker on untrusted run never silently weakens isolation.

---

## H. Definition of Done

- [ ] Direct, Worktree, and Snapshot backends verified end-to-end; Docker backend built and verified with fake runner (**explicitly marked `built, not verified on real Docker`**).
- [ ] Rollback previews changes and saves a `pre-rollback` snapshot first.
- [ ] Nothing merges without explicit confirmation; `merge`/`discard`/`rollback` are not AI tools.
- [ ] All 15 Gate 1 conditions implemented and tested.
- [ ] Prettier, `typecheck`, `lint`, `build`, full Vitest suite, demo script, and Electron smoke test pass.

---

## I. How You Can Try It (Windows PowerShell)

```powershell
# 1. Run WP-16 tests
pnpm exec vitest run packages/core/test/wp16-env.test.ts

# 2. Run interactive worktree + snapshot demo
node packages/core/scripts/demo-worktree-snapshot.mjs

# 3. Smoke check
pnpm --filter @athanga/desktop smoke
```

---

## J. Risks and Open Points

1. **Docker live verification:** Deferred until Docker Desktop + WSL2 is installed before `WP-17` (clearly marked in Completion Report).
2. **Windows `git worktree remove` AV locks:** Handled with `--force` + `prune` and clear error if still locked.
3. **WP-10 `env.*` raw `root` params:** Existing WP-10 file methods stay untouched behind `F-02` folder grants for backward compatibility; all new WP-16 methods accept `projectId` only.

---

## K. Request

**Gate 2:** Do you approve [WP-16-environments-worktrees-snapshots-docker.md](file:///c:/Athanga/DOCS/plans/WP-16-environments-worktrees-snapshots-docker.md)?  
**And please reply with your choice on Condition #1:** **`CONFIRM CR-008`** *(keep with the tightened `CR-010` guardrails)* or **`REVOKE CR-008`** *(Docker-only allow-everything)*?
