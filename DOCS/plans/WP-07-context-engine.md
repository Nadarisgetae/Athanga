# IMPLEMENTATION PLAN: WP-07 · M6-A Context engine core

Status: **Awaiting Gate 2 approval**
Branch: `wp-07-context-engine` (to be created from `main` at `8207cce`)
Date: 2026-12-28

---

## A. GOAL AND SCOPE

**Goal:** Build the internal Context Engine (`M6-A`) in `packages/core/src/context/` so every model request fits the target model's context window, preserves instructions and recent messages, keeps long conversations working via cached rolling summaries, never leaks secrets or untrusted project instructions, and cleanly signals `CONTEXT_TOO_LARGE` so the router can switch to a larger model.

**Included:**
- Migration 2 adding the `summaries` table (`thread_id`-scoped with `ON DELETE CASCADE`).
- `DELETE_THREAD_CLEANUP` updated to include `'summaries'`.
- `SummariesRepo` (internal Core repo) and `ConversationSource` interface + `ThreadConversationSource`.
- `ContextEngine` with `build(source, options)`:
  - Priority packing (#1 system + trusted instructions/memory, #2 tools, #3 latest message, #4 recent messages with head+tail trimming of long tool results, #5 summary of older messages, #6 reserved slot for related files from WP-22).
  - Token counting via shared `@athanga/shared` `estimateTokens` / `TokenCounter` (F-28) with a safety margin and optional real-usage calibration factor.
  - Rolling summaries at 70% of the target model's available window, keeping a fixed recent tail verbatim, discarding stale summaries when covered messages are edited or deleted.
  - Instruction/memory loader for **trusted projects only** (`ATHANGA.md`, `CLAUDE.md`, `.athanga/memory/`) with token caps and expanded secret deny-list + realpath symlink containment (F-31).
  - `CONTEXT_TOO_LARGE` error when fixed items + latest message exceed the window.
- Tiny update in `packages/gateway`: allow `ChatOptions.build` to be async (`CanonicalRequest | Promise<CanonicalRequest>`) and handle `CONTEXT_TOO_LARGE` in `ModelGateway.chat()` by skipping retries/cooldowns and preferring a larger-context candidate.
- Runnable demo script (`packages/core/scripts/demo-context.mjs`) filling a synthetic 200-message chat and showing sizes before/after packing and summarizing.
- Comprehensive unit and integration tests (including `fake-provider`).

**Explicitly NOT included:**
- Project file index, `.gitignore` walker, ripgrep search, tree-sitter symbols, or `FileWatcher` (arrives in **WP-22 · M6-B**).
- Real SQLite-backed `RunConversationSource` or `runs` table (arrives in **WP-17 · M15**).
- AI tools for writing `.athanga/memory/` notes (arrives in **WP-20 / WP-23** with ask-first rules).
- Chat UI screen or new RPC namespaces exposed to the renderer (**WP-08 · M20-A**).
- Any new npm dependencies.

---

## B. DECISIONS MADE

All 9 Gate 1 conditions are locked into this plan:

1. **`{run}` via `ConversationSource` & `summaries.run_id` decision:**
   - `context.build()` accepts a `ConversationSource` (or a `{ thread: id }` shortcut resolved by `ContextEngine` via `ThreadConversationSource`).
   - `{ run }` uses a `ConversationSource` test stand-in (`MemoryRunSource` in tests). The real SQLite adapter arrives in WP-17.
   - **Decision on `summaries.run_id`:** Defer adding `run_id` until **WP-17** when the `runs` table exists. Adding a nullable FK-less column now would weaken integrity and add unused schema (ANDREJ #2 Simplicity First). `summaries` in Migration 2 references `threads(id) ON DELETE CASCADE` only.
2. **Stale summary invalidation:**
   - Each `summaries` row stores `covered_count`, `up_to_message_id`, and `covered_hash` (SHA-256 of ordered `{ id, role, parts }` in `messages[0 .. covered_count - 1]`).
   - On every `build()`, if the prefix length shrinks, `messages[covered_count - 1].id !== up_to_message_id`, or the SHA-256 hash differs (edit or delete inside the covered range), **the summary row is deleted immediately**, a notice is recorded in `leftOut`, and packing proceeds without the stale summary.
3. **Rolling summaries & untouched recent tail:**
   - `MIN_RECENT_MESSAGES = 6` messages (or all messages if `<= 6`) stay verbatim and are never summarized.
   - Rolling merge: when unsummarized older messages push total estimated tokens above 70% of the available window, summarize `(previous summary text + newly older slice before the recent tail)` into one replacement summary preserving **Goals**, **Decisions**, **File names**, and **Open questions**.
   - Original messages in `messages` are never altered or deleted.
   - If summarizing fails, keep any prior valid summary, drop the oldest messages that do not fit, and emit a clear notice (`summary_failed_dropped_oldest`).
4. **70% threshold & model window choice:**
   - `SUMMARIZE_THRESHOLD = 0.70`, applied to `availableBudget = Math.max(0, contextSize - replyReserve)`.
   - When the router may switch models, `ModelGateway.chat()` invokes `build(candidate.model)` **for each candidate model**, so `context.build()` always uses **the current candidate model's `contextSize`**.
5. **Project trust gate (F-31):**
   - Only read `ATHANGA.md`, `CLAUDE.md`, and `.athanga/memory/` when the thread/run is linked to a project whose DB row has `trust = 'trusted'`.
   - Threads with `projectId === null` or `trust = 'untrusted'` load **zero** instruction and memory files.
6. **Token caps on instructions & memory:**
   - Defaults: `DEFAULT_INSTRUCTIONS_TOKEN_CAP = 2000` (combined `ATHANGA.md` + `CLAUDE.md`), `DEFAULT_MEMORY_TOKEN_CAP = 1000` (combined `.athanga/memory/`).
   - Also bounded relative to the target model's `availableBudget` (max 25% for instructions, max 15% for memory) so small models still keep room for conversation.
   - Truncated deterministically with a `[...truncated]` marker and recorded in `leftOut`.
7. **Secret deny-list & symlink protection:**
   - Never read or auto-include: `.env`, `.env.*`, `*.pem`, `*.key`, `*.pfx`, `*.p12`, `id_rsa`, `id_rsa.*`, `id_ed25519`, `id_ed25519.*`, `id_ecdsa`, `id_ecdsa.*`, `.npmrc`, `.netrc`, `.git-credentials`, `secrets.*`, `.aws/credentials`.
   - Resolve `realpathSync()` and verify strict containment inside the resolved `projectRoot`; skip symlinks that escape.
8. **`CONTEXT_TOO_LARGE` handling:**
   - If system prompt + capped instructions/memory + tools + latest message exceed `availableBudget`, `context.build()` throws `CoreError('CONTEXT_TOO_LARGE', ...)`.
   - `ModelGateway.chat()` recognizes `code === 'CONTEXT_TOO_LARGE'` from `options.build(candidate.model)`: **0 retries**, **no key pause/cooldown**, skip straight to remaining candidates preferring larger `contextSize`, emit `switched` if switching, or yield `{ type: 'error', code: 'CONTEXT_TOO_LARGE', message }` if none fits.
9. **Dependencies:** Zero new npm packages (uses Node built-ins `node:crypto`, `node:fs`, `node:path`, `node:sqlite`, plus existing `@athanga/shared`, `@athanga/gateway`, `@athanga/fake-provider`).

**Note on naming:** Per `CR-001`, use `ATHANGA.md` and `.athanga/memory/` (plus `CLAUDE.md` for Claude Code compatibility).

---

## C. FILES

### Modified
| File | Purpose |
|---|---|
| `packages/gateway/src/types.ts` | Allow `ChatOptions.build` to return `CanonicalRequest \| Promise<CanonicalRequest>`. |
| `packages/gateway/src/router.ts` | `await options.build(candidate.model)`; handle `CONTEXT_TOO_LARGE` (0 retries, no pause, prefer larger `contextSize`). |
| `packages/core/src/db/migrations.ts` | Add Migration 2 (`summaries` table with `thread_id`, `text`, `covered_count`, `up_to_message_id`, `covered_hash`, `token_estimate`, `created_at`, `updated_at`). |
| `packages/core/src/db/repositories.ts` | Add `'summaries'` to `DELETE_THREAD_CLEANUP`; add `SummariesRepo` and `ProjectsLookupRepo` (minimal read helper `getById` for trust/path). |
| `packages/core/src/host.ts` | Instantiate `ContextEngine` (internal, wired to DB + `gateway.chat` summarizer callback) and expose via getter on `CoreHost` (no new public UI RPC namespace). |
| `packages/core/src/index.ts` | Export context engine types/classes and `SummariesRepo`. |
| `DOCS/table-register.md` | Note Migration 2 `summaries` and updated `DELETE_THREAD_CLEANUP`. |
| `PROGRESS.md` | Track task progress and close WP-07. |

### Created
| File | Purpose |
|---|---|
| `packages/core/src/context/types.ts` | `ConversationSource`, `ContextBuildOptions`, `BuiltContext`, `LeftOutEntry`, `SummaryRecord`, `SummarizerFn`. |
| `packages/core/src/context/instructions.ts` | Secret deny-list (`isSecretFileName`), symlink-safe reader, trust-gated loader for `ATHANGA.md`, `CLAUDE.md`, `.athanga/memory/` with token caps. |
| `packages/core/src/context/engine.ts` | `ContextEngine`, `computeCoveredHash`, head+tail tool-result trimmer, rolling summarizer, priority packer, token calibration helper. |
| `packages/core/src/context/thread-source.ts` | `ThreadConversationSource` adapting `ThreadsRepo` + `MessagesRepo` + `SummariesRepo` + `projects` table to `ConversationSource`. |
| `packages/core/src/context/index.ts` | Re-exports. |
| `packages/core/test/context.test.ts` | Unit + integration tests (all required WP-07 checks + fake-provider smaller-model rebuild & `CONTEXT_TOO_LARGE` switch). |
| `packages/core/scripts/demo-context.mjs` | Runnable 200-message synthetic chat demo printing before/after sizes and left-out summary. |

---

## D. TASK LIST

1. **Task 1 — Gateway async `build` + `CONTEXT_TOO_LARGE` routing (small)**
   - Update `packages/gateway/src/types.ts` and `packages/gateway/src/router.ts`.
   - Test: add `CONTEXT_TOO_LARGE` candidate-switch test in `packages/gateway/test/gateway.test.ts` (verifying 0 retries, no key pause, switches to larger model, and errors with `CONTEXT_TOO_LARGE` if none fits).
   - Run gateway build, typecheck, lint, tests. Commit.

2. **Task 2 — Migration 2 (`summaries`) + `SummariesRepo` + `DELETE_THREAD_CLEANUP` (small)**
   - Update `packages/core/src/db/migrations.ts`, `packages/core/src/db/repositories.ts`, and `DOCS/table-register.md`.
   - Test: migration upgrade from v1 → v2 creates backup + `summaries`; deleting a thread removes its `summaries` row.
   - Run core build, typecheck, lint, tests. Commit.

3. **Task 3 — Types, secret deny-list & trust-gated instruction/memory loader (medium)**
   - Create `packages/core/src/context/types.ts` and `packages/core/src/context/instructions.ts`.
   - Test: untrusted project and no-project load nothing; every deny-list pattern (`.env`, `.env.*`, `*.pem`, `*.key`, `*.pfx`, `*.p12`, `id_rsa*`, `.npmrc`, `.netrc`, `.git-credentials`, `secrets.*`, `.aws/credentials`) and escaping symlink are rejected; token caps enforced.
   - Commit.

4. **Task 4 — `ContextEngine` + `ThreadConversationSource` + `CoreHost` wiring (medium–large)**
   - Create `packages/core/src/context/engine.ts`, `packages/core/src/context/thread-source.ts`, `packages/core/src/context/index.ts`.
   - Wire into `packages/core/src/host.ts` and `packages/core/src/index.ts` (using a `gateway.chat` `summarize` callback — zero circular imports).
   - Test: write `packages/core/test/context.test.ts` covering:
     - 200-message synthetic chat fits a small model (`4096` tokens)
     - Switching to a smaller model rebuilds the request via `ModelGateway.chat()` + `fake-provider`
     - Early decision survives summarizing (scripted summarizer)
     - Rolling summary merges previous summary + new older messages while preserving recent tail verbatim
     - Editing a message inside the covered range discards the stale summary
     - Deleting a message inside the covered range discards the stale summary
     - Summarizer failure drops oldest messages gracefully and reports it in `leftOut`
     - Oversized tool results are trimmed keeping start and end
     - Latest message exceeding the window throws `CONTEXT_TOO_LARGE`
     - `{ run }` works via `MemoryRunSource` test stand-in
     - Originals in `messages` remain untouched after summarizing
     - Thread delete removes `summaries`
     - Token calibration updates estimate factor from reported usage
   - Commit.

5. **Task 5 — Demo script, full verification & close WP-07 (small)**
   - Create `packages/core/scripts/demo-context.mjs`.
   - Run Prettier on touched files, `pnpm typecheck`, `pnpm lint`, `pnpm build`, `pnpm test`, `node packages/core/scripts/demo-context.mjs`, and `pnpm --filter @athanga/desktop smoke`.
   - Update `PROGRESS.md`, commit, tag `wp-07-done`, and present Completion Report.

---

## E. INTERFACES

### Migration 2 (`summaries`)
```sql
CREATE TABLE summaries (
  id TEXT PRIMARY KEY,
  thread_id TEXT NOT NULL UNIQUE REFERENCES threads(id) ON DELETE CASCADE,
  text TEXT NOT NULL,
  covered_count INTEGER NOT NULL CHECK (covered_count >= 0),
  up_to_message_id TEXT NOT NULL,
  covered_hash TEXT NOT NULL,
  token_estimate INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
```

*(Nullable `run_id` intentionally deferred until WP-17 when `runs` is created.)*

### `ContextEngine.build(source, options)`
```ts
export interface ContextBuildOptions {
  contextSize: number;
  replyReserve: number;
  systemPrompt?: string | undefined;
  tools?: ToolDefinition[] | undefined;
  safetyMargin?: number | undefined; // default 0.12 (12% headroom)
  summarizeThreshold?: number | undefined; // default 0.70
  keepRecentMessages?: number | undefined; // default 6
  instructionsTokenCap?: number | undefined; // default 2000
  memoryTokenCap?: number | undefined; // default 1000
  relatedFiles?: Array<{ path: string; content: string }> | undefined; // slot for WP-22
  signal?: AbortSignal | undefined;
}

export interface BuiltContext {
  system: string;
  messages: CanonicalMessage[];
  tools: ToolDefinition[];
  tokenEstimate: number;
  availableBudget: number;
  usedSummary: boolean;
  leftOut: LeftOutEntry[];
  notices: string[];
}
```

### `ConversationSource`
```ts
export interface ConversationSource {
  readonly kind: 'thread' | 'run';
  readonly id: string;
  getProjectContext(): {
    projectId: string | null;
    path: string | null;
    trust: 'untrusted' | 'trusted';
  } | null;
  listMessages(): ContextMessage[];
  loadSummary(): SummaryRecord | null;
  saveSummary(input: SaveSummaryInput): SummaryRecord;
  deleteSummary(): void;
}
```

---

## F. TESTS

| Test | File | Covers |
|---|---|---|
| `CONTEXT_TOO_LARGE` skips retries & switches to larger model | `packages/gateway/test/gateway.test.ts` | Condition #8 |
| Migration v1→v2 backup + `summaries` cascade delete | `packages/core/test/db.test.ts` | Condition #9 (`thread delete removes summaries`) |
| Secret deny-list + symlink escape + trust gate + token caps | `packages/core/test/context.test.ts` | Conditions #5, #6, #7, #9 |
| 200-message chat fits small model (`4096`) | `packages/core/test/context.test.ts` | Condition #9 |
| Smaller-model rebuild via `ModelGateway` + `fake-provider` | `packages/core/test/context.test.ts` | Condition #4, #9 |
| Early decision survives summarizing (scripted summarizer) | `packages/core/test/context.test.ts` | Condition #3, #9 |
| Rolling summary merges old summary + new slice, tail verbatim | `packages/core/test/context.test.ts` | Condition #3 |
| Edit message inside covered range discards stale summary | `packages/core/test/context.test.ts` | Condition #2 |
| Delete message inside covered range discards stale summary | `packages/core/test/context.test.ts` | Condition #2 |
| Summarizer failure drops oldest & reports notice | `packages/core/test/context.test.ts` | Error resilience |
| Latest message too large throws `CONTEXT_TOO_LARGE` | `packages/core/test/context.test.ts` | Condition #8 |
| `{ run }` via `MemoryRunSource` test stand-in | `packages/core/test/context.test.ts` | Condition #1 |
| Originals untouched after summarizing | `packages/core/test/context.test.ts` | DoD |
| Token estimate calibration from real usage | `packages/core/test/context.test.ts` | F-28 |

---

## G. SECURITY CHECKS

- **Rule 5 (untrusted data):** Project files and memory notes are only loaded when `projects.trust === 'trusted'`. Threads without a project load none.
- **Rule 6 (path containment):** `instructions.ts` resolves `realpathSync()` and rejects any file/symlink escaping `projectRoot`.
- **Rule 3 / secret hygiene:** Expanded deny-list blocks `.env`, `.env.*`, `*.pem`, `*.key`, `*.pfx`, `*.p12`, `id_rsa*`, `id_ed25519*`, `id_ecdsa*`, `.npmrc`, `.netrc`, `.git-credentials`, `secrets.*`, `.aws/credentials`.
- **Rule 1 / architecture:** `packages/core` stays free of Electron imports; `context` stays internal (not exposed to renderer).

---

## H. DEFINITION OF DONE

- [ ] A very long chat (200 messages) keeps working on a small model (`fake-provider`).
- [ ] The build function works for both `{ thread }` and `{ run }` sources (via `ConversationSource` + test stand-in).
- [ ] Switching to a smaller model rebuilds the request to fit.
- [ ] Early decision survives summarizing; rolling summaries keep recent tail verbatim.
- [ ] Editing or deleting a message inside the summarized range discards the stale summary.
- [ ] Original messages are untouched by summarizing.
- [ ] Untrusted projects and no-project threads load zero instruction/memory files.
- [ ] Instruction and memory token caps are enforced.
- [ ] Secret files (`.env`, `.npmrc`, `.netrc`, `.git-credentials`, `*.pfx`, `*.p12`, `secrets.*`, `.aws/credentials`, etc.) and escaping symlinks are never auto-included.
- [ ] Latest message too large raises `CONTEXT_TOO_LARGE`, and the router skips retries/cooldowns to pick a larger model.
- [ ] Deleting a thread removes its `summaries` row.
- [ ] Typecheck, lint, build, all tests, demo script, and Electron smoke pass.
- [ ] `PROGRESS.md` updated and repo tagged `wp-07-done`.

---

## I. HOW YOU CAN TRY IT

After completion (PowerShell):
```powershell
node packages/core/scripts/demo-context.mjs
pnpm test packages/core/test/context.test.ts
```
Expected: prints a 200-message chat's raw token size, packed size for a large model vs. a 4,096-token small model, summary text preserving an early decision, trimmed tool output, and verification that `.env` / `.npmrc` were ignored.

---

## J. RISKS AND OPEN POINTS

- **Token estimate accuracy:** `estimateTokens` uses `chars / 4` plus a 12% safety margin and can be calibrated from reported usage. Some dense code/JSON can tokenize closer to `chars / 3`, which the margin + calibration handle without pulling in heavy BPE tables.
- **No real `run` table yet:** `{ run }` is verified against `MemoryRunSource` now; WP-17 will attach the real SQLite adapter and decide whether to add `run_id` to `summaries`.
- **No UI yet:** WP-07 is internal Core; WP-08 (Chat mode) will wire `ContextEngine` into live chats and surface `notices` (e.g. "older messages summarized" / "context too large").

---

## K. REQUEST

**Do you approve this plan, or what do you want changed?**
