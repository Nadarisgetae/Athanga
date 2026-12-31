# IMPLEMENTATION PLAN: WP-17 · M15 Agent runtime

Date: 2026-12-30  
Status: **DONE (implemented & verified on `wp-17-agent-runtime`)**  
Branch (once approved): `wp-17-agent-runtime`  
Follows: `DOCS/ATHANG_MASTER_PLAN.md` (§2.4, WP-17, M15, F-10, F-14, F-18, F-20, F-26, F-28, F-34) and `SKILLS FOR CODING/ANDREJ`

---

## Change Request note: `CR-012` (folder placement deviation)
- **Approved at Gate 1 (Q3):** Build the agent runtime in **`packages/core/src/runtime/`** (instead of a separate `packages/agents/` workspace package) to match `mcp/`, `plugins/`, `env/`, `scopes/`, and `permissions/` with zero circular dependencies and minimal boilerplate.
- **Revisit point:** **`WP-26`** (re-evaluate splitting into `packages/agents` if runtime grows large enough to benefit from a separate package).
- Recorded in `DECISIONS.md` once Gate 2 approves.

---

## A. Goal and Scope

**Included (`M15`):**
1. **Migration 8 (`runs`, `run_events`, `checkpoints`):** Durable step-by-step storage with monotonic per-run `seq` in `run_events`, `agent_spec_json`, `env_kind`, `worktree_id`, `tainted`, `step_budget`, `retry_at`, and `snapshot_id` on `checkpoints` (`F-26`).
2. **`AgentSpec` & `runtime.*` RPCs:** `runtime.start` (takes `projectId`, never a path!), `runtime.pause`, `runtime.resume` (supports `extendSteps: true` for +30 steps), `runtime.cancel`, `runtime.list`, `runtime.get`, `runtime.replay` (from SQLite `run_events`).
3. **Real SQLite `RunConversationSource` (`kind: 'run'`, `F-14`):** Uses trimming only (no schema change to `summaries` table — see Decision #9).
4. **Core agent loop (`packages/core/src/runtime/engine.ts`):**
   - Complete-reply-only model calls via `ModelGateway.chat({ build: (model) => ... })` (never executes tools mid-stream).
   - Per-tool pipeline: `M11` scope check (narrowed by `AgentSpec.tools`) → schema validation (`M8`) → unrepairable tool error counts toward 5-in-a-row failure cap → `PermissionGuard` (`M12`, with persisted `tainted` per `F-18` & `CR-010`) → snapshot before write/execute (with 15 s time guard + size caps; always on `CR-010` allow-everything!) → execute tool → redact + 32 KB cap → persist `run_events` + `checkpoints`.
   - Single-writer guard refusing a second writing run in the same `Direct` folder.
   - `singleToolCallPerTurn` support for weaker models, `TodoWrite` visible in context, and closing check summary labeled as **"Model's own claim (not independently verified):"**.
5. **Limits, loop detector, gateway error mapping, license stub (`F-10`):**
   - Default limits (Q1): 30 steps (pause → resume grants +30), same call+result 3× in recent window incl. `A, B, A, B` (warn once → pause), 5 consecutive failed tool calls (pause), optional `maxTokens`/`maxRequests` (Q2: unset by default).
   - Gateway errors: no quota → `paused` (`pauseReason: 'quota'`, `retryAt`), auth/`ALL_PROVIDERS_FAILED` → `paused` (`auth`/`provider`), `LICENSE_INVALID` stub → `paused` (`license`), `CONTEXT_TOO_LARGE` → shrink once via `ContextEngine` then pause (`context_limit`).
6. **Crash recovery & cancel semantics:**
   - Core startup marks `running`/`waiting_approval` runs as `paused` (`pauseReason: 'crash'`), expires their pending `approvals` rows (`deny`, `"expired after Core restart"`), and **never repeats** an in-flight tool call (injects `result_unknown` message on resume).
   - Cancel aborts model call & active command, marks waiting approvals `deny` (`"cancelled by user"`), records explicit `"cancelled"` tool result, and keeps any worktree for review.
7. **Subagents:** `maxDepth = 2`, `maxSubagentsPerRun = 5`; child steps & tokens roll up to parent; child `tools` strictly intersected with parent; inherits `projectId`, `envRoot`, `worktreeId`, `tainted`.
8. **Streams (`F-20`, `F-34`):** Live `run:<id>` (carrying monotonic `seq`, replayable from `run_events` via `runtime.replay`) and `agents` (one summary per run rebuilt from `runs`).
9. **CLI demo script (`demo-agent-runtime.mjs`)** fixing a failing test in a sample project via fake provider, plus comprehensive tests covering all 14 Condition #17 scenarios.

**Explicitly NOT included (deferred):**
- Agent/Team markdown/YAML file loading → **`WP-18` (`M16`)** (which will populate `AgentSpec`).
- Agent monitoring / Office UI screens → **`WP-19` / `WP-25`**.
- Live Docker isolation runs (Q4: Docker Desktop not installed locally yet → deferred; WP-17 tests run on `Direct` and `Worktree`).
- Real license key check → **`WP-31` (`M24`)** (stub hook ready in WP-17).
- Persisted rolling summaries for agent runs (Decision #9: trimming only in WP-17).

---

## B. Decisions Made (all 17 Gate 1 conditions + Q1–Q4)

| # | Decision | Detail |
|---|---|---|
| 1 | **Snapshot timing & checkpoint** | Take a snapshot **before any step containing a `write` or `execute` tool call** (and ALWAYS before every step while `CR-010` allow-everything is ON). Each `checkpoints` row stores `snapshot_id`, so rolling back that ID restores the state immediately *before* that step. |
| 2 | **Run tools + snapshot guards** | `Bash` / `execute` tools also trigger snapshots. Snapshot calls run under a **15 s timeout guard** plus `SnapshotService`'s 5 MB/file and 100 MB total caps. If snapshot fails while `CR-010` allow-everything is ON, the run pauses instead of running un-snapshotted; otherwise logs a notice and continues. |
| 3 | **`AgentSpec` persisted verbatim** | `{ name, instructions, tools?, task, model?, maxSteps, singleToolCallPerTurn? }` stored in `runs.agent_spec_json`. `WP-18` fills this exact shape from `.athanga/agents/*.md`. |
| 4 | **`projectId`-only & fixed environment** | `runtime.start` accepts `projectId` (never a raw path). Policy engine picks `direct` / `worktree` / `docker` at start; stored on the run and immutable for the run's lifetime. |
| 5 | **Approvals on crash & cancel** | **Crash (startup recovery):** expire pending approvals for the run (`status: 'deny'`, `decision_note: 'expired after Core restart'`), pause run (`crash`), ask again on resume. **Cancel:** mark waiting approval `deny` (`'cancelled by user'`) and unblock waiter immediately so run exits cleanly to `cancelled`. |
| 6 | **Worktrees kept on exit** | `done`, `failed`, and `cancelled` runs keep their `worktree_id` for review; `runtime.resume` re-attaches to that exact worktree. Runtime **never** calls `merge` or `discard`. |
| 7 | **Single writer in Direct folder** | Active-writer lock map (`directWriters`) refuses starting a second writing run (any run allowed `write`/`execute`) in the same `Direct` folder. |
| 8 | **Gateway error behavior** | Every model call uses `build(model)`. No quota / rate limit → `paused` (`quota`, saving `retryAt`). Auth failure or `ALL_PROVIDERS_FAILED` → `paused` (`auth`/`provider`). `LICENSE_INVALID` → `paused` (`license`). `CONTEXT_TOO_LARGE` → **shrink once** via `ContextEngine` (tight `keepRecentMessages: 2`, minimal tools/system), then pause (`context_limit`) if it still fails. |
| 9 | **Run summaries: trimming only** | **No schema change to `summaries` table** (`summaries.thread_id` is `NOT NULL UNIQUE REFERENCES threads(id)`). `RunConversationSource` uses trimming only (`loadSummary()` → `null`, `saveSummary()` → no-op) and rebuilds exact history from `run_events` on resume. Avoids a SQLite table rebuild migration. |
| 10 | **Redaction, size cap, `tainted`** | Tool results & errors pass through `Redactor.redactString(...)` **before** saving to `run_events`. Each `payload_json` capped at **32 KB** (truncated cleanly with marker). `tainted` (`0`/`1`) is persisted directly on `runs`. |
| 11 | **Exact definitions** | **Step:** 1 model call + all tool calls from that reply. **Loop:** identical `(toolName, canonicalInput, resultSha256)` appearing **3×** within the last **6** completed calls (catches `A, A, A` and alternating `A, B, A, B, A, B`); warns model once, then pauses (`loop`). **Extend after 30:** resume with `extendSteps: true` adds **+30** to `step_budget`. **Request cap:** counts logical loop calls (1 per `gateway.chat()` call), NOT internal gateway retries. |
| 12 | **Unrepairable tool call** | Returns plain error `toolResult` to the model and increments `consecutiveFailures` toward the 5-in-a-row pause cap. |
| 13 | **Subagents** | `maxDepth = 2` (root = 0, child = 1, grandchild = 2), `maxSubagentsPerRun = 5`. Child steps & tokens add to root parent counters/caps; `tools` intersected with parent's list; inherits `projectId`, `envRoot`, `worktreeId`, `tainted`. |
| 14 | **Cancelled tool call** | Records an explicit `toolResult` event with `{ status: 'cancelled', content: 'Tool call cancelled by user.' }`. |
| 15 | **Sequence & replay** | `run_events` stores monotonic `seq` per `run_id` (`UNIQUE(run_id, seq)`). `runtime.replay({ runId, afterSeq? })` replays directly from SQLite; live events also publish on `run:<id>` and `agents`. |
| 16 | **Closing statement label** | Final summary saved with prefix **`"Model's own claim (not independently verified):"`**. |
| 17 | **Answers Q1–Q4** | Q1: defaults confirmed. Q2: optional `maxTokens`/`maxRequests` unset by default. Q3: `packages/core/src/runtime/` (`CR-012`, revisit at `WP-26`). Q4: Docker Desktop not installed locally — deferred; WP-17 tests run on `Direct` and `Worktree`. |

---

## C. Files

**To update (docs & migrations):**
- `DECISIONS.md` — add `CR-012` (`packages/core/src/runtime/` placement deviation, revisit at `WP-26`).
- `PROGRESS.md` — track WP-17 & close.
- `packages/core/src/db/migrations.ts` — Migration 8 (`runs`, `run_events`, `checkpoints`).

**To create (`packages/core/src/runtime/`):**
- `packages/core/src/runtime/types.ts` — `AgentSpec`, `RunState`, `PauseReason`, `RunRecord`, `RunEventRecord`, `CheckpointRecord`, `RunLimits`, `LicenseCheckFn`.
- `packages/core/src/runtime/repositories.ts` — `RunsRepo`, `RunEventsRepo`, `CheckpointsRepo` (incl. monotonic `seq` assignment and `replayAfter(runId, afterSeq)`).
- `packages/core/src/runtime/run-source.ts` — SQLite-backed `RunConversationSource` (`kind: 'run'`, `F-14`, trimming only).
- `packages/core/src/runtime/loop-detector.ts` — canonical JSON normalizer + recent-6 window detector catching `A, A, A` and alternating `A, B, A, B, A, B` (warn once → pause).
- `packages/core/src/runtime/engine.ts` — `AgentRuntime` (state machine, loop, snapshot-before-step w/ 15 s guard, `directWriters` single-writer lock, gateway error handling, cancel, crash recovery, subagent spawning, `run:<id>` + `agents` events).
- `packages/core/src/runtime/index.ts` — barrel exports.

**To create (service, tests, demo):**
- `packages/core/src/services/runtime.ts` — `RuntimeService` (`runtime.start`, `runtime.pause`, `runtime.resume`, `runtime.cancel`, `runtime.list`, `runtime.get`, `runtime.replay`).
- `packages/core/test/wp17-runtime.test.ts` — all 14 Condition #17 tests using `@athanga/fake-provider` / scripted gateway.
- `packages/core/scripts/demo-agent-runtime.mjs` — sample project with failing test fixed by scripted fake-provider agent, printing every step, approval, snapshot ID, and closing claim.

**To modify (minimal surgical edits):**
- `packages/core/src/permissions/repositories.ts` — add `expirePendingByRun(runId, note)` on `ApprovalsRepo` (for crash & cancel cleanup).
- `packages/core/src/host.ts` — instantiate repos, `AgentRuntime`, `RuntimeService`, run startup crash recovery (`recoverInterruptedRuns()`).
- `packages/core/src/index.ts` — export `./runtime/index.js` and `./services/runtime.js`.
- `packages/core/test/db.test.ts` — bump expected schema version `7 → 8`, assert `runs`, `run_events`, `checkpoints`, bump synthetic upgrade test `8 → 9`.

---

## D. Task List (build order)

1. **Task 1 — `CR-012`, Migration 8 (`runs`, `run_events`, `checkpoints`), and repos** *(small)*
   - Update `DECISIONS.md`; add Migration 8; add `expirePendingByRun` in `ApprovalsRepo`; create `runtime/types.ts` and `runtime/repositories.ts`; update `db.test.ts`.
   - Verify: `vitest run packages/core/test/db.test.ts`.
2. **Task 2 — `RunConversationSource` & `LoopDetector`** *(small)*
   - Create `runtime/run-source.ts` and `runtime/loop-detector.ts`.
3. **Task 3 — `AgentRuntime` core loop, recovery, subagents, snapshot & error handling** *(large)*
   - Create `runtime/engine.ts` and `runtime/index.ts`.
4. **Task 4 — `RuntimeService` RPCs & `CoreHost` wiring** *(medium)*
   - Create `services/runtime.ts`, wire in `host.ts` (incl. startup crash recovery), export in `index.ts`.
   - Verify: `pnpm typecheck; pnpm lint; pnpm build`.
5. **Task 5 — Full test suite (`wp17-runtime.test.ts`), demo script, verification & close** *(medium)*
   - Implement all 14 Condition #17 tests and `demo-agent-runtime.mjs`.
   - Run Prettier, `typecheck`, `lint`, `build`, full Vitest suite (`--maxWorkers=4`), demo script, and Electron smoke test.
   - Update `PROGRESS.md`, commit, tag `wp-17-done`, present §2.6 Completion Report.

---

## E. Interfaces

### Tables (Migration 8, owner `M15`)
- **`runs`**: `id`, `parent_run_id`, `depth`, `project_id`, `env_kind`, `env_root`, `worktree_id`, `agent_spec_json`, `task_text`, `state`, `pause_reason`, `pause_detail`, `retry_at`, `tainted`, `steps_used`, `step_budget`, `tokens_used`, `requests_used`, `subagents_spawned`, `consecutive_failures`, `loop_warned`, `limits_json`, `closing_claim`, `error_message`, `created_at`, `updated_at`.
- **`run_events`**: `id`, `run_id`, `seq` (`UNIQUE(run_id, seq)`), `type`, `payload_json` (redacted, ≤ 32 KB), `created_at`.
- **`checkpoints`**: `id`, `run_id`, `step_index`, `snapshot_id`, `in_flight_tool_id`, `state_json`, `created_at`.

### RPCs (`runtime.*`)
- `runtime.start({ agent, task, projectId, unattended?, envOverride?, limits? })` → `{ run }`
- `runtime.pause({ runId })` → `{ run }`
- `runtime.resume({ runId, extendSteps? })` → `{ run }`
- `runtime.cancel({ runId })` → `{ run }`
- `runtime.list({ projectId? })` → `{ runs }`
- `runtime.get({ runId })` → `{ run }`
- `runtime.replay({ runId, afterSeq? })` → `{ events }`

---

## F. Tests (`packages/core/test/wp17-runtime.test.ts` + `db.test.ts`)

1. Fixes a failing test in a small sample project (scripted fake provider).
2. Cancel mid-model-call AND mid-command (records `"cancelled"` tool result).
3. Kill/restart Core mid-tool → marks `paused` (`crash`), expires pending approval, resumes **without repeating** the in-flight tool (`result_unknown` injected).
4. Loop detection including alternating **`A, B, A, B`** (warns once, then pauses).
5. Quota exhaustion pauses with `retryAt`.
6. License pause with stub returning `LICENSE_INVALID`.
7. Approval **allow** and **deny** flows (plus pending approval cancelled on `runtime.cancel`).
8. Subagent cannot widen `tools`/permissions; enforces depth ≤ 2 & max count; steps/tokens count against parent.
9. Taint (`untrusted: true`) persisted on `runs` and asks again on network call (`CR-010`).
10. Step cap (30 → pause → resume with `extendSteps: true` grants +30) & 5-consecutive-failure cap (incl. unrepairable tool call).
11. Context rebuilt from `run_events` on resume after simulated restart.
12. Two writing runs refused in the same `Direct` folder.
13. Secrets scrubbed by `Redactor` before saving to `run_events` (zero raw secret on disk).
14. `CR-010` allow-everything still takes a snapshot before every write/execute step.

---

## G. Security Checks (§3.2)

- `runtime.start` accepts `projectId` only (never raw path).
- Environment locked at start; runtime never merges or discards worktrees.
- Pending approvals always expire on crash/cancel (never auto-approved).
- Secrets redacted & payloads capped at 32 KB before persisting `run_events`.
- Subagents strictly narrow parent permissions and cap depth/count.
- Persisted `tainted` survives crashes (`F-18` / `CR-010`).
- Closing summary explicitly labeled as model's own claim.

---

## H. Definition of Done

- [ ] Sample failing-test task finished from `demo-agent-runtime.mjs`.
- [ ] Cancel, pause, and resume work cleanly.
- [ ] Crash recovery never repeats an in-flight change.
- [ ] Loop detection (incl. `A, B, A, B`) works.
- [ ] All 17 Gate 1 conditions implemented and verified by tests.
- [ ] Prettier, `typecheck`, `lint`, `build`, full Vitest suite, demo script, and Electron smoke test pass.

---

## I. How You Can Try It (Windows PowerShell)

```powershell
pnpm exec vitest run packages/core/test/wp17-runtime.test.ts
node packages/core/scripts/demo-agent-runtime.mjs
pnpm --filter @athanga/desktop smoke
```

---

## J. Risks and Open Points

1. **Docker Desktop (Q4):** Not installed locally (deferred); live Docker isolation tests remain marked deferred until installed.
2. **Event replay vs memory EventBus:** `EventBus` memory buffer can evict old events; `runtime.replay` reads straight from SQLite `run_events` so UI/clients never lose history.

---

## K. Request

**Do you approve this plan (`WP-17 · M15 Agent runtime`), or what would you like changed?**  
*(Also let me know if Docker Desktop is now installed; otherwise keeping Q4 marked deferred.)*
