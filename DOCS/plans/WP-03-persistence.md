# IMPLEMENTATION PLAN: WP-03 · M3 Persistence

Status: **WAITING GATE 2** (do not build until approved)
Date: 2026-12-26
Branch (once approved): `wp-03-persistence`

---

## A. GOAL AND SCOPE

**Included:**
- SQLite storage layer in `packages/core/src/db/` using **built-in `node:sqlite` (`DatabaseSync`)** — **zero new dependencies and zero native rebuilds** (verified live in Electron 45's bundled Node `v24.23.0` with zero warnings).
- Database file `athanga.db` inside `%APPDATA%\Athanga\` (injected `dataDir` so tests use temp folders). Create `backups/` and `attachments/` subdirectories.
- Safe SQLite pragmas on open: `journal_mode = WAL`, `foreign_keys = ON`, `secure_delete = ON`.
- Tiny `withTransaction(db, fn)` helper (`BEGIN` / `COMMIT` / `ROLLBACK`).
- Forward-only **migration runner**:
  - Schema version tracked in `schema_migrations` table.
  - **Backs up `athanga.db` before running pending migrations** using `VACUUM INTO` (safe with WAL mode), keeping the last **3** backups in `backups/`.
  - Refuses to open a database whose version is newer than the app (`CoreError('DB_NEWER_THAN_APP', ...)`).
  - Detects corrupted/unreadable database files via `PRAGMA quick_check(1)`, **never deletes them silently**, and throws a clear error naming the file and backup folder.
- **Migration 1** creating the 7 initial tables (`F-47`, `F-35`, `F-37`, Part 5.1):
  1. `settings` (`key` PK, `value_json`, `updated_at`)
  2. `projects` (`id` PK, `name`, `path` UNIQUE, `trust` CHECK `'untrusted' | 'trusted'`, `created_at`, `updated_at`)
  3. `threads` (`id` PK, `title`, `mode`, `project_id` nullable FK → `projects(id) ON DELETE SET NULL`, `created_at`, `updated_at`)
  4. `messages` (`id` PK, `thread_id` FK → `threads(id) ON DELETE CASCADE`, `role`, `parts_json`, `model` nullable, `status` CHECK `'streaming' | 'done' | 'cancelled' | 'failed'`, `created_at`, `updated_at`)
  5. `providers` (`id` PK, `name`, `format`, `base_url`, `enabled`, `config_json`, `created_at`, `updated_at`)
  6. `provider_keys` (`id` PK, `provider_id` FK → `providers(id) ON DELETE CASCADE`, `label`, `last4`, `purposes_json`, `enabled`, `sort_order`, `created_at` — **never stores secrets**)
  7. `usage` (`id` PK, `key_id` nullable FK → `provider_keys(id) ON DELETE SET NULL`, `provider_id`, `model`, `input_tokens`, `output_tokens`, `attempt`, `outcome`, `latency_ms`, `created_at`)
- Streaming-reply safety helpers (used by `WP-08` chat service, `F-13`, `F-34`):
  - On DB open, mark any leftover `messages.status = 'streaming'` rows as `'failed'`.
  - Methods for creating user/assistant messages, throttled partial-reply updates, resetting partial text on `reset` event, and finalizing status (`done`, `cancelled`, `failed`).
- Deletion cascade (`F-36`): deleting a thread permanently removes its messages (`ON DELETE CASCADE`) and cleans up any attachment files referenced by those messages (never touches future `runs`). Explicit `DELETE_THREAD_CLEANUP` registry constant in code for later modules (`summaries` in `WP-07`) to extend.
- **`PersistenceService`** registered on Core `Router`:
  - `settings.get`, `settings.set` (owner `M3`)
  - `threads.create`, `threads.list`, `threads.rename`, `threads.delete` (owner `M3`)
  - `messages.list` (owner `M3`)
  - **No UI-callable `messages.create/update`** — only internal Core chat service (`WP-08`) writes messages so the renderer cannot forge a model reply.
- Wire `PersistenceService` into `CoreHost` when Main sends `paths` (before sending `ready`).
- Minimal plain black-and-white **Threads** test panel in `apps/desktop/src/renderer/src/App.tsx` (create, list, rename, delete thread with plain `window.confirm` before permanent delete) so persistence is testable across restarts immediately.
- Extend `apps/desktop/scripts/smoke.mjs` + `main/index.ts` smoke check to create a thread, kill/restart Core, and confirm the thread is still there!

**Explicitly NOT included:**
- No `better-sqlite3` or `drizzle-orm` (using built-in `node:sqlite` + tiny typed SQL repos).
- No `vault.json` or `safeStorage` encryption (`WP-04`).
- No `summaries` (`WP-07`), `permission_rules`/`audit_log`/`approvals` (`WP-09`), `scope_rules` (`WP-12`), `mcp_servers` (`WP-13`), `plugin_installs` (`WP-14`), `runs`/`run_events`/`checkpoints` (`WP-17`), `tasks` (`WP-19`), `board_entries` (`WP-26`).
- No chat streaming UI (`WP-08`).
- No `attachments` upload UI (`WP-08`) — only creates the folder and cleans up referenced files on thread delete.

---

## B. DECISIONS MADE

- **SQLite driver:** Built-in **`node:sqlite` (`DatabaseSync`)** — verified working inside Electron 45 (`Node v24.23.0`), Vitest (`Node 25`), and CI (`Node 26`) with zero native rebuilds and zero new dependencies.
- **Query layer:** Tiny typed SQL repository classes (ANDREJ #2 Simplicity First; zero ORM churn).
- **Backup method:** SQLite `VACUUM INTO ?` (atomic snapshot even in WAL mode; keeps last 3 backups in `backups/`).
- **Data directory:** `%APPDATA%\Athanga\` via Electron `app.getPath('userData')` (injected into Core via `paths` control message; tests use `mkdtempSync`).
- **Permanent chat delete:** No trash; `secure_delete = ON` overwrites deleted text inside `athanga.db`.
- **Zero new npm dependencies** in `WP-03`.
- **Note on `CoreHost`:** Keep existing `CoreHost` tests working cleanly — when no `paths` control message arrives (e.g., pure RPC router tests), DB is not opened; when `paths` arrives (real Electron or DB tests), Core opens `athanga.db` and runs migrations before sending `ready`.

---

## C. FILES

### New files in `packages/core`
- `packages/core/src/db/database.ts` — `openDatabase(dataDir)` (`node:sqlite`, WAL, FK, `secure_delete`, `quick_check`, corruption handling, `withTransaction`, `backupDatabase` via `VACUUM INTO`, keep-3 rotation).
- `packages/core/src/db/migrations.ts` — `MIGRATIONS` array (Migration 1 creates the 7 initial tables + `schema_migrations`), `runMigrations()`, `DB_NEWER_THAN_APP` check, startup backup before migrating.
- `packages/core/src/db/repositories.ts` — typed SQL repositories: `SettingsRepo`, `ThreadsRepo`, `MessagesRepo` (internal-only writes, `recoverInterruptedStreaming()`, `resetMessageParts()`), `DELETE_THREAD_CLEANUP` note.
- `packages/core/src/services/persistence.ts` — `PersistenceService` registering `settings.get/set`, `threads.create/list/rename/delete`, `messages.list` on Core `Router`.
- `packages/core/test/db.test.ts` — full plain-Node tests (migrations, backup & keep-3, `DB_NEWER_THAN_APP`, corrupt DB preserved not deleted, leftover `streaming` → `failed`, `reset` empties partial reply, thread delete cascade + attachment file cleanup, persistence across close/reopen, crash mid-write leaves openable DB, RPC service methods, no UI message-write method exposed).

### Updated files
- `packages/core/src/host.ts` — open `athanga.db` and register `PersistenceService` on `onPaths` (closing DB cleanly in `shutdown()`).
- `packages/core/src/index.ts` — export DB helpers, repositories, and `PersistenceService`.
- `apps/desktop/src/renderer/src/App.tsx` — add plain **Threads** test panel (input + Create, list with Rename/Delete + confirmation).
- `apps/desktop/src/main/index.ts` — extend smoke check to create a thread, kill/restart Core, verify thread persists, then delete the test thread cleanly.
- `DOCS/table-register.md` — concise reference table of the Part 5.1 database register and owning WPs.
- `PROGRESS.md` — live task updates.

---

## D. TASK LIST

1. **Create branch & write `database.ts` + `migrations.ts` (Migration 1)** *(medium)*
   - What: Implement `openDatabase`, pragmas, `withTransaction`, `VACUUM INTO` backups (keep 3), corruption detection (never delete), `DB_NEWER_THAN_APP`, and Migration 1 (7 tables).
   - Verify: `pnpm --filter @athanga/core typecheck` passes.

2. **Write `repositories.ts` + `DOCS/table-register.md`** *(medium)*
   - What: `SettingsRepo`, `ThreadsRepo`, `MessagesRepo` (including `recoverInterruptedStreaming()`, `resetMessageParts()`, thread delete cascade + attachment cleanup).
   - Verify: `pnpm --filter @athanga/core typecheck` passes.

3. **Write `PersistenceService` & wire into `CoreHost`** *(medium)*
   - What: Register `settings.get/set`, `threads.create/list/rename/delete`, `messages.list` (no UI message-write method). Open DB on `onPaths` (before `ready`), close cleanly on `shutdown`. Note: `CoreHost` registers `PersistenceService` once at construction (waiting for `db` handle set on `onPaths`) OR registers on `onPaths` before `sendReady()`.
   - Verify: `pnpm --filter @athanga/core build`.

4. **Write comprehensive `packages/core/test/db.test.ts`** *(medium)*
   - What: Cover persistence across restart, migration from v0 → v1 + backup + keep-3, `DB_NEWER_THAN_APP`, corrupt DB preserved, `streaming` → `failed` recovery, `reset` clears partial text, delete cascade + attachment file removal, simulated mid-write abort/rollback leaves DB openable, and RPC contract checks (plus confirming no `messages.create/update` RPC exists).
   - Verify: `pnpm test packages/core/test/db.test.ts`.

5. **Add plain Threads test panel to `App.tsx` & extend Electron smoke check** *(small)*
   - What: Add Create / List / Rename / Delete (with confirm) threads section in `App.tsx`. Extend smoke check in `main/index.ts` to verify `node:sqlite` opens inside real Electron 45 `utilityProcess`, persists a thread across Core restart, and cleans up.
   - Verify: `pnpm typecheck`, `pnpm lint`, `pnpm build`, `pnpm test`, `pnpm --filter @athanga/desktop smoke`.

6. **Close `WP-03`** *(small)*
   - What: Update `PROGRESS.md`, commit final task, tag `wp-03-done`, present Completion Report.

---

## E. INTERFACES

### RPC methods (owner: `M3`)
- `settings.get`: `{ key: string }` → `{ key: string, value: unknown | null }`
- `settings.set`: `{ key: string, value: unknown }` → `{ ok: true }`
- `threads.create`: `{ title: string, mode?: 'chat' | 'ide' | 'agent', projectId?: string | null }` → `Thread`
- `threads.list`: `{ projectId?: string | null }` → `{ threads: Thread[] }`
- `threads.rename`: `{ id: string, title: string }` → `Thread`
- `threads.delete`: `{ id: string }` → `{ ok: true }`
- `messages.list`: `{ threadId: string }` → `{ messages: Message[] }`

### Internal-only DB repositories (Core services only, never RPC)
- `MessagesRepo.appendUserMessage(threadId, parts)`
- `MessagesRepo.createStreamingAssistantMessage(threadId, model)`
- `MessagesRepo.updateAssistantParts(messageId, parts)` (called ~1/s by `WP-08`)
- `MessagesRepo.resetAssistantParts(messageId)` (`F-13` `reset` event)
- `MessagesRepo.finalizeMessage(messageId, status, parts?)`
- `MessagesRepo.recoverInterruptedStreaming()` (called on every DB open)

---

## F. TESTS

- Plain-Node `db.test.ts` on isolated temp folders (zero Electron):
  - Open creates `athanga.db`, `backups/`, `attachments/` with `WAL`, `foreign_keys = 1`, `secure_delete = 1`.
  - Migration 1 creates all 7 tables cleanly.
  - Pre-migration backup created and capped at **3** files.
  - Newer schema version rejected with `DB_NEWER_THAN_APP`.
  - Corrupted database file throws clear error and **remains on disk untouched**.
  - Leftover `streaming` message flips to `failed` on reopen.
  - `resetAssistantParts` empties partial reply cleanly (`F-13`).
  - Thread persistence across close/reopen.
  - Deleting a thread cascades to its messages and removes referenced attachment files strictly inside `attachments/` (blocking path traversal!).
  - Rolled-back transaction / killed child write leaves `athanga.db` clean and openable (`PRAGMA quick_check`).
  - `settings.get/set`, `threads.*`, `messages.list` work over `Router`; `messages.create` returns `NOT_FOUND`.
- Real Electron smoke test (`smoke.mjs`):
  - Verifies `node:sqlite` runs inside Electron 45 `utilityProcess`, creates a thread, kills & restarts Core, confirms the thread survives, and deletes it.

---

## G. SECURITY CHECKS

- Rule 3.2 #3: `provider_keys` stores metadata only (`label`, `last4`, `purposes`, `enabled`, `sort_order`) — **never** secret keys.
- Attachment cleanup resolves paths strictly inside `<dataDir>/attachments/` so a malformed attachment path can never delete files outside it.
- Renderer cannot forge model replies (no `messages.create` / `messages.update` RPC).
- Corrupt DB is never silently deleted.
- Zero new npm dependencies.

---

## H. DEFINITION OF DONE

- [ ] Threads, messages, and settings persist after restarting Core and the app.
- [ ] Pre-migration backups work and keep at most 3 copies.
- [ ] Newer DB version refused with `DB_NEWER_THAN_APP`.
- [ ] Corrupted DB file preserved with clear error.
- [ ] Deleting a thread permanently removes its messages and safe attachment files (`secure_delete = ON`).
- [ ] Leftover `streaming` replies recover as `failed`; `reset` empties partial text.
- [ ] Interrupted write leaves DB openable (`quick_check` passes).
- [ ] Real Electron 45 smoke check proves `node:sqlite` persistence across Core restart.
- [ ] All unit tests run in plain Node without Electron.
- [ ] `pnpm typecheck`, `pnpm lint`, `pnpm build`, `pnpm test`, `pnpm --filter @athanga/desktop smoke` pass.
- [ ] Universal DoD (§2.9) checked, `PROGRESS.md` updated, Completion Report shown, tagged `wp-03-done`.

---

## I. HOW YOU CAN TRY IT

In PowerShell from `c:\Athanga`:

```powershell
pnpm --filter @athanga/desktop dev
```

1. In the **Threads** section, create two threads, rename one, close the app, reopen it — both threads are still there.
2. Delete a thread (confirm the prompt), reopen — it's gone permanently.
3. Check `%APPDATA%\Athanga\` — you'll see `athanga.db`, `backups/`, and `attachments/`.

---

## J. RISKS AND OPEN POINTS

1. **`node:sqlite` bundled behavior across platforms:** Verified on Windows Electron 45 (`Node v24.23.0`); CI on Node 26 LTS will verify it too. Note Node 26 emits no `better-sqlite3` rebuild issues.
2. **Existing `CoreHost` tests:** `CoreHost` tests that don't send `paths` stay lightweight with zero disk I/O.
3. **One small cleanup note:** `attachments/` deletion must guard against `..` or absolute paths before calling `unlink`.
4. **Note on `CoreError` in `db.test.ts`:** Re-use `CoreError` from `packages/core/src/router.ts` (`DB_NEWER_THAN_APP`, `NOT_FOUND`, `TOOL_FAILED`).

---

## K. REQUEST (Gate 2)

Do you approve this plan (`DOCS/plans/WP-03-persistence.md`), or what would you like changed?
