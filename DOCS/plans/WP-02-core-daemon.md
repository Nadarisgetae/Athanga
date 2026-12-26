# IMPLEMENTATION PLAN: WP-02 · M2 Core daemon (with control channel)

Status: **WAITING GATE 2** (do not build until approved)
Date: 2026-12-26
Branch (once approved): `wp-02-core-daemon`

---

## A. GOAL AND SCOPE

**Included:**
- Tiny backwards-compatible contract update (**`CR-005`**) in `@athanga/shared`:
  - Add optional `coreInstanceId` (UUID) to `hello` message schema so the renderer distinguishes a window reload (same ID → replay) from a Core restart (new ID → drop `seq`, fail pending calls with `CORE_RESTARTED`).
  - Add `REPLAY_GAP` to `ERROR_CODES` so `afterSeq` older than the retained buffer is reported explicitly instead of silently skipping events.
- Create **`packages/core`** (`@athanga/core`) with **zero Electron imports**:
  - `Transport` interface (`send`, `onMessage`, `onClose`) + `createMemoryTransportPair()` for plain-Node tests.
  - Typed RPC `Router` (`method(name, { params, result })`, namespace owner check backed by `METHOD_NAMESPACES` (`F-25`), `hello` handshake with `PROTOCOL_VERSION` & `coreInstanceId`, `INVALID_PARAMS` / `NOT_FOUND` / `PROTOCOL_MISMATCH`, safe error serialization keeping stack traces in logs only, runtime `params` validation always and `result`/`event` validation in dev/test).
  - Cancellation (`cancel(id)` → `AbortSignal`), with stream ID = request UUID (`F-21`), and a single `settled` guard so cancel racing with completion emits **exactly one** terminal event/response.
  - `EventBus` with named streams (`F-20`), per-stream sequence numbers, **count- AND byte-capped ring buffer**, explicit `REPLAY_GAP` on overflow, subscriber detachment on transport `close` **without cancelling running jobs**, and a `TextBatcher` (~50 ms) with mandatory `flush()` before terminal events (`done` / `error`).
  - `Service` interface (`name`, `register(router, bus)`, `stop()`) + service registry (`stopAll()` on shutdown).
  - Core-side **control channel** (`F-01`) client: handles `paths` → `ready`, `folderGrant`, `shutdown` (stop services + flush logs), `activeRuns` query callback, and typed async calls for `encrypt`, `decrypt`, `openExternal` with timeouts.
  - Small `Logger` interface + default rotating JSON-lines file writer (buffered normal writes, **immediate write for `error` level**, flush on `shutdown`, **7 days / 50 MB** retention, every record scrubbed through `Redactor` (`F-05`)).
  - `SystemService`: `system.ping`, `system.countdown` (cancellable streaming demo), and `system.subscribe` (attach + `afterSeq` replay with `REPLAY_GAP`).
  - `CoreHost` orchestrating transport attachment/detachment, control channel, services, logger, and clean shutdown.
- Wire **`apps/desktop`** to replace `core-stub.ts`:
  - Thin Electron `utilityProcess` adapter `apps/desktop/src/main/core-entry.ts` (all Electron glue stays here — `packages/core` stays Electron-free).
  - Update `apps/desktop/electron.vite.config.ts` and `main/index.ts` to fork `core-entry.js` and forward `activeRuns` / `openExternal` control calls.
  - Add minimal typed renderer RPC client (`apps/desktop/src/renderer/src/rpc-client.ts`) tracking `coreInstanceId`, `lastSeq` per stream, `CORE_RESTARTED` on ID change, `REPLAY_GAP` notice, and safe unsubscribe on reload.
  - Update the plain black-and-white `App.tsx` test screen: text box, **Ping**, **Countdown**, **Cancel**, and live event list (plus clear status/error line on `REPLAY_GAP` or Core restart).
- Extend `apps/desktop/scripts/smoke.mjs` to test a live `system.ping`, live countdown + reload replay (no missing/duplicate events), and kill Core mid-countdown recovery inside real Electron.

**Explicitly NOT included:**
- No SQLite / Drizzle database (`WP-03`).
- No `safeStorage` vault handlers (`WP-04`) — `encrypt`/`decrypt` control methods are wired on the Core client side and wait for `WP-04` Main handlers.
- No Model Gateway (`WP-05`) or Chat UI (`WP-08`).
- No socket transport for the headless CLI (deferred per `M2` spec).
- No oRPC or Pino runtime packages (zero new dependencies).

---

## B. DECISIONS MADE

- **Own tiny Zod RPC layer** over `@athanga/shared` (zero new deps). *Alternative noted in `DECISIONS.md`: oRPC (stable v1, v2 beta) — revisit only if the router outgrows a small module.*
- **Log retention:** **7 days and 50 MB max**, rotating by size/date; buffered normal writes, immediate writes on `error`, flush on `shutdown`, behind a swappable `Logger` interface.
- **`CR-005` (from user's review):**
  - `hello` carries optional `coreInstanceId` (UUID generated once per Core boot).
  - `REPLAY_GAP` added to `ERROR_CODES` and returned by `system.subscribe` when `afterSeq` falls behind the ring buffer.
  - Ring buffer bounded by **both** event count (default 1,000 events/stream) and bytes (default 2 MB/stream).
  - `TextBatcher` flushes before any terminal event (`done` / `error`).
  - Transport `close` drops subscribers **without** cancelling running jobs.
  - Validate `params` always at runtime; validate `result`/`event` payloads when `validateOutput` is enabled (true in dev & tests).
- **Zero new npm dependencies** in `WP-02`.

---

## C. FILES

### Updated shared contract (`CR-005`)
- `packages/shared/src/contracts/protocol.ts` — add optional `coreInstanceId: uuidSchema.optional()` on `helloMessageSchema`.
- `packages/shared/src/contracts/errors.ts` — add `'REPLAY_GAP'` to `ERROR_CODES`.
- `packages/shared/test/contracts.test.ts` — test `coreInstanceId` on `hello` and `REPLAY_GAP`.
- `DECISIONS.md` — record `CR-005` and oRPC / Pino evaluation notes.

### New `packages/core` (`@athanga/core`, zero Electron imports)
- `packages/core/package.json` — `@athanga/core`, dep `@athanga/shared: workspace:*`.
- `packages/core/tsconfig.json` — extends `../../tsconfig.base.json`.
- `packages/core/src/transport.ts` — `Transport` interface + `createMemoryTransportPair()`.
- `packages/core/src/logger.ts` — `Logger` interface + `RotatingJsonLogger` (buffered normal writes, immediate errors, `flush()`, size + age rotation, `Redactor`).
- `packages/core/src/event-bus.ts` — `EventBus` (named streams, `seq`, count+byte ring buffer, `REPLAY_GAP`, transport subscriber management detached on close) + `TextBatcher` (~50 ms interval + `flush()`).
- `packages/core/src/router.ts` — `defineMethod()`, `Router` (namespace owner check against `METHOD_NAMESPACES`, `hello` + `coreInstanceId`, request/response, `cancel(id)` → `AbortSignal`, single-terminal `settled` guard, safe error mapping, optional output validation).
- `packages/core/src/control.ts` — Core-side `ControlChannel` client (`paths`, `ready`, `folderGrant`, `shutdown`, `activeRuns`, `encrypt`, `decrypt`, `openExternal` with timeouts).
- `packages/core/src/service.ts` — `Service` interface + registry.
- `packages/core/src/services/system.ts` — `SystemService` (`system.ping`, `system.countdown`, `system.subscribe`).
- `packages/core/src/host.ts` — `CoreHost` tying `coreInstanceId`, `Router`, `EventBus`, `ControlChannel`, `Logger`, `Service`s, and `shutdown()` together.
- `packages/core/src/index.ts` — public barrel exports.
- `packages/core/test/router.test.ts` — ping, bad params, protocol mismatch, duplicate namespace rejected, `coreInstanceId` returned, cancel race with completion emits exactly one final event, output validation, safe error redaction.
- `packages/core/test/event-bus.test.ts` — `seq` ordering, `afterSeq` replay with zero dupes/gaps, count overflow → `REPLAY_GAP`, byte overflow → `REPLAY_GAP`, port `close` detaches subscriber without cancelling running job, `TextBatcher` flushes before terminal event.
- `packages/core/test/logger.test.ts` — redaction, buffered flush on `shutdown`, immediate `error` write, Windows size rotation & old-file retention pruning.
- `packages/core/test/control.test.ts` — `paths` → `ready`, `folderGrant` tracked, `activeRuns` reply, `encrypt`/`decrypt` timeout handling, `shutdown` stops services & flushes logs.

### Updated `apps/desktop`
- `apps/desktop/package.json` — add `@athanga/core: workspace:*`.
- `apps/desktop/src/main/core-entry.ts` — thin `utilityProcess` adapter booting `CoreHost` (replaces `core-stub.ts`).
- `apps/desktop/src/main/index.ts` — fork `core-entry.js` instead of `core-stub.js`; handle `openExternal` control message cleanly in Main; remove `core-stub.ts`.
- `apps/desktop/electron.vite.config.ts` — swap `core-stub` input for `core-entry`.
- `apps/desktop/src/renderer/src/rpc-client.ts` — minimal typed renderer client (`hello` handshake, `coreInstanceId` change detection → `CORE_RESTARTED` + reset `seq`, `request`, `cancel`, `subscribe` with `afterSeq` + `REPLAY_GAP` handling).
- `apps/desktop/src/renderer/src/App.tsx` — plain black-and-white test screen: text box, **Ping**, **Countdown**, **Cancel**, status line, live event list.
- `apps/desktop/scripts/smoke.mjs` & smoke hook in `main/index.ts` — verify `system.ping`, reload mid-countdown replay (no dupes/gaps), and kill Core mid-countdown recovery.

### Tracking
- `PROGRESS.md` — live task updates.

---

## D. TASK LIST

1. **Apply `CR-005` contract update in `@athanga/shared` & record in `DECISIONS.md`** *(small)*
   - What: Add optional `coreInstanceId` on `helloMessageSchema`, `'REPLAY_GAP'` on `ERROR_CODES`, unit tests, and `CR-005` in `DECISIONS.md`.
   - Verify: `pnpm --filter @athanga/shared typecheck && pnpm test packages/shared/test/contracts.test.ts`.

2. **Scaffold `packages/core` and implement `transport.ts` + `logger.ts` + tests** *(medium)*
   - What: Create `packages/core` (zero Electron imports), install workspace link (`pnpm install`), implement `Transport` + memory pair and `RotatingJsonLogger` (buffered normal, immediate error, flush, 7-day / 50 MB rotation, `Redactor`).
   - Verify: `pnpm test packages/core/test/logger.test.ts` (including Windows rotation & redaction).

3. **Implement `EventBus`, `TextBatcher`, and replay tests** *(medium)*
   - What: Stream naming validation, `seq`, count + byte ring buffer, `REPLAY_GAP`, subscriber detach on transport close (no job abort), `TextBatcher` flush-before-terminal.
   - Verify: `pnpm test packages/core/test/event-bus.test.ts`.

4. **Implement `Router`, `Service`, `ControlChannel`, `SystemService`, and `CoreHost` + tests** *(large)*
   - What: Typed `defineMethod`, namespace duplicate guard (`F-25`), `hello` + `coreInstanceId`, `cancel(id)` with single-terminal `settled` guard, `ControlChannel`, `system.ping`/`system.countdown`/`system.subscribe`, `CoreHost` lifecycle + clean `shutdown`.
   - Verify: `pnpm test packages/core/test/router.test.ts packages/core/test/control.test.ts`; confirm zero `electron` imports in `packages/core`.

5. **Wire `core-entry.ts` into `apps/desktop` (replacing `core-stub.ts`)** *(medium)*
   - What: Build Electron `utilityProcess` adapter wrapping `CoreHost` and `MessagePort`; update `electron.vite.config.ts` and `main/index.ts`.
   - Verify: `pnpm --filter @athanga/desktop typecheck && pnpm --filter @athanga/desktop build`.

6. **Build renderer RPC client & plain black-and-white test screen** *(medium)*
   - What: Implement `rpc-client.ts` (`coreInstanceId` tracking, `CORE_RESTARTED`, `REPLAY_GAP`, `afterSeq` replay) and update `App.tsx` (text box, Ping, Countdown, Cancel, event list).
   - Verify: `pnpm --filter @athanga/desktop typecheck && pnpm --filter @athanga/desktop build`.

7. **Extend Electron smoke test with WP-02 checks & full verification** *(medium)*
   - What: Verify live `system.ping` over `MessagePort`, window reload mid-countdown (no missing/duplicate events), kill Core mid-countdown (UI detects new `coreInstanceId` and recovers). Run `format:check`, `typecheck`, `lint`, `build`, `test`, `smoke`. Commit & tag `wp-02-done`.
   - Verify: all checks exit `0`; Completion Report presented.

---

## E. INTERFACES

### Updated `hello` message (`CR-005`)
```ts
{ kind: 'hello', protocolVersion: 1, coreInstanceId?: '<uuid>' } // Core always sets coreInstanceId
```

### Updated `ERROR_CODES` (`CR-005`)
Adds `'REPLAY_GAP'` alongside existing codes.

### Core `SystemService` methods
- `system.ping`: params `{ text: string }`, result `{ text: string, uptimeMs: number, coreInstanceId: string }`
- `system.countdown`: params `{ from: number, intervalMs?: number }`, result `{ streamId: string }` (streams `tick { value }` and terminal `done` / `cancelled` on `system` or `<requestId>`? — **uses `stream: 'system'`? No! To match `F-21` ("stream id equals request id") and Part 5.4 stream names (`system`, `thread:<id>`, `run:<id>`, `terminal:<id>`), `system.countdown` publishes on `system` with `{ requestId, value }` AND returns `{ stream: 'system', requestId }` so `cancel(requestId)` aborts the countdown cleanly without inventing an unregistered stream prefix!**)
- `system.subscribe`: params `{ stream: StreamName, afterSeq?: number }`, result `{ stream: StreamName, latestSeq: number, replayedCount: number }` (returns `REPLAY_GAP` error if `afterSeq` is older than the buffer's earliest event).

### `Logger` interface
```ts
export interface Logger {
  debug(msg: string, meta?: Record<string, unknown>): void;
  info(msg: string, meta?: Record<string, unknown>): void;
  warn(msg: string, meta?: Record<string, unknown>): void;
  error(msg: string, meta?: Record<string, unknown>): void;
  flush(): Promise<void>;
  close(): Promise<void>;
}
```

---

## F. TESTS

- **Unit & integration (plain Node, zero Electron):**
  - `contracts.test.ts`: `hello` with/without `coreInstanceId`, `REPLAY_GAP` error code.
  - `logger.test.ts`: planted secret scrubbed by `Redactor`, buffered `info` flushed on `flush()`/`close()`, `error` written immediately, size rotation creates rotated file, old files pruned by retention limit (tested on Windows temp dir).
  - `event-bus.test.ts`: sequence monotonicity, `afterSeq` replay with zero dupes/gaps, **count overflow → `REPLAY_GAP`**, **byte overflow → `REPLAY_GAP`**, port `close` detaches subscriber without cancelling active job, `TextBatcher` flushes before terminal event.
  - `router.test.ts`: `hello` mismatch → `PROTOCOL_MISMATCH`, `hello` returns `coreInstanceId`, `system.ping` typed round-trip, bad params → `INVALID_PARAMS`, unknown method → `NOT_FOUND`, duplicate namespace owner throws, error stack traces omitted from wire response, **cancel right as countdown finishes emits exactly one terminal event/response**.
  - `control.test.ts`: `paths` → `ready`, `folderGrant` stored, `activeRuns` answered, `encrypt`/`decrypt` timeout fails cleanly, `shutdown` stops services and flushes logs.
- **Real Electron smoke test (`apps/desktop/scripts/smoke.mjs`):**
  - Existing `WP-01` checks (`no-require`, `no-process`, CSP, minimal preload keys, blocked navigation/new windows).
  - Live `system.ping` over real `MessageChannelMain` `MessagePort`.
  - **Reload mid-countdown:** start countdown, reload window (`webContents.reload()`), confirm same `coreInstanceId` and no missing/duplicate `tick` sequence numbers.
  - **Kill Core mid-countdown:** start countdown, kill Core `utilityProcess`, confirm auto-restart, new `coreInstanceId`, and UI recovers cleanly.

---

## G. SECURITY CHECKS

- Rule 3.2 #4: All log records (and wire error messages) pass through `Redactor`; stack traces stay in Core logs only.
- Rule 3.2 #9: Control channel (`paths`, `folderGrant`, `encrypt`, `decrypt`, `openExternal`, `activeRuns`, `shutdown`) stays strictly Main↔Core — never exposed over the renderer `MessagePort`.
- Runtime `params` validation always enabled on every RPC request (`INVALID_PARAMS` on mismatch).
- Zero `electron` imports inside `packages/core` (verified by a grep/import check in tests or build).
- Zero new npm packages (nothing added to attack surface).

---

## H. DEFINITION OF DONE

- [ ] `system.ping` returns from Core with typed params, result, and `coreInstanceId`.
- [ ] `system.countdown` streams events and can be cancelled; racing cancel vs finish emits exactly one terminal event.
- [ ] Reloading the window mid-countdown replays missed events with no gaps or duplicates (same `coreInstanceId`).
- [ ] Buffer overflow (count or byte cap) returns `REPLAY_GAP` instead of silently dropping events.
- [ ] Killing Core mid-countdown causes recovery with a new `coreInstanceId` and `CORE_RESTARTED` for pending calls.
- [ ] Wrong protocol version and bad params give clear errors (`PROTOCOL_MISMATCH`, `INVALID_PARAMS`).
- [ ] Duplicate namespace owner registration is rejected.
- [ ] Logger scrubs secrets, buffers normal writes, writes errors immediately, flushes on `shutdown`, and rotates cleanly on Windows.
- [ ] `packages/core` has zero Electron imports and all Core tests run in plain Node.
- [ ] `pnpm format:check`, `pnpm typecheck`, `pnpm lint`, `pnpm build`, `pnpm test`, and `pnpm --filter @athanga/desktop smoke` all pass.
- [ ] Universal DoD (§2.9) checked, `PROGRESS.md` & `DECISIONS.md` updated, Completion Report shown, repo tagged `wp-02-done`.

---

## I. HOW YOU CAN TRY IT

After Gate 2 and build complete, run in PowerShell from `c:\Athanga`:

```powershell
pnpm --filter @athanga/desktop dev
```

Expected:
1. Type text and click **Ping** → prints the echoed text, Core uptime, and `coreInstanceId`.
2. Click **Countdown** → events stream in (`5, 4, 3, ...`); click **Cancel** to stop mid-way.
3. Click **Countdown**, press `Ctrl+R` mid-way → window reloads and catches up on missed events with **same** `coreInstanceId` and no duplicates.
4. Check `%APPDATA%\Athanga\logs\` → redacted JSONL log file exists.
5. Run `pnpm --filter @athanga/desktop smoke` to see all automated Electron IPC/reload/crash checks pass.

---

## J. RISKS AND OPEN POINTS

1. **Reload timing in Electron smoke test:** `webContents.reload()` tears down the old `MessagePort` and calls `connectCore()` again on load; `renderer` must persist `lastSeq` / `coreInstanceId` in `sessionStorage` so reload replay actually verifies end-to-end persistence across the page reload!
2. **File rotation on Windows:** Renaming an open log file handle can fail with `EPERM`/`EBUSY` on Windows if a stream isn't closed/drained first — `RotatingJsonLogger` will serialize writes through a promise queue and close the handle cleanly before rotating (and unit test covers this on Windows).
3. **Output validation performance:** Enabling Zod validation on `result`/`event` in dev & tests catches contract bugs immediately while keeping production lean.
4. **`wp-01` push status:** `main` has `WP-01` merged locally; not pushed to GitHub yet (user can ask whenever ready).

---

## K. REQUEST (Gate 2)

Do you approve this plan (`DOCS/plans/WP-02-core-daemon.md`), or what would you like changed?
