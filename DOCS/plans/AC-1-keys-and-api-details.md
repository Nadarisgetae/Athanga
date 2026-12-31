# IMPLEMENTATION PLAN: AC-1 · Keys and API details (LimitTracker)

Date: 2026-12-31  
Status: **DONE — Checkpoint A & Checkpoint B complete (`ac-1-done`, 159/159 tests + Electron smoke PASS)**  
Branch (once approved): `ac-1-keys-api-details` (branched from `main` after merging `WP-17`)  
Source spec: `DOCS/plans/Additional_componenet-1--`  
Follows: `DOCS/ATHANG_MASTER_PLAN.md` (§2.4, M4, M5, M23, F-05, F-09, F-35) and `SKILLS FOR CODING/ANDREJ`

---

## A. Goal and Scope

**Included (`AC-1` — two checkpoints per spec §10):**

### Checkpoint A: Core Engine (`LimitTracker`, Gateway, RPCs)
1. **Additive Migration 9 (`packages/core/src/db/migrations.ts`):**
   - `usage`: add `tokens_estimated INTEGER NOT NULL DEFAULT 0` and `request_kind TEXT NOT NULL DEFAULT 'chat'` (`'chat' | 'completion' | 'test'`). *(Already has separate `input_tokens` and `output_tokens` — zero destructive table rebuild!)*
   - `provider_keys`: add `group_id TEXT NULL`, `tier TEXT NOT NULL DEFAULT 'unknown'` (`'free' | 'paid' | 'unknown'`), `limit_overrides_json TEXT NOT NULL DEFAULT '{}'`. *(Already has `created_at` serving as `added_at`!)*
   - New table `key_groups`: `id`, `provider_id`, `label`, `owner_hint`, `origin` (`'auto' | 'manual'`), `confirmed` (`0 | 1`), `created_at`.
   - New table `limit_reports`: `id`, `scope_type` (`'key' | 'group'`), `scope_id`, `provider_id`, `model` (`'*'` or model id), `dimension` (`'requests' | 'tokens_in' | 'tokens_out' | 'tokens_total' | 'money'`), `window` (`'minute' | 'hour' | 'day' | 'month'`), `limit_val`, `remaining_val`, `resets_at`, `source`, `read_at`, `drift`.
2. **Limit profile & header parser (`packages/core/src/keys/profiles.ts`):**
   - Profiles: **`groq`** (`x-ratelimit-*-requests` = **RPD**, `x-ratelimit-*-tokens` = **TPM**, org-scoped), **`openai`** (generic, inferred window labeled), **`anthropic`** (`anthropic-ratelimit-*-remaining` / `-reset` ISO timestamps), **`openrouter`** (`GET /api/v1/key` defensive Zod schema + local 20 RPM free-model cap + owner grouping), **`gemini`** (local counting, DST-aware midnight `America/Los_Angeles`), **`custom`** (generic header fallback + counting only).
   - Parses plain numbers, durations (`7.66s`, `2m59.56s`, `6m0s`), and ISO/HTTP timestamps.
3. **`LimitTracker` (`packages/core/src/keys/limit-tracker.ts`):**
   - Buckets with `scope`, `dimension`, `window`, `windowKind` (`rolling` or `fixed`), `resetRule` (`header`, `utc_midnight`, `pacific_midnight`, `rolling`), `limit`, `used`, `remaining`, `resetsAt`, `source`, `readAt`, `drift`.
   - Real time-zone reset math using built-in `Intl.DateTimeFormat` (`UTC` and `America/Los_Angeles`, DST-safe — zero new packages!).
   - Clock-jump guard (> 1 min discards short-window counts).
   - Rolling per-second (last 60 s) & per-minute (last 24 h) memory counters, rebuilt at startup from `usage` + latest unexpired `limit_reports`.
   - All 5 events: `requestStarted` (reserves 1 request + estimated sent tokens, increments in-flight), `requestFinished` (swaps reservation for real usage or `~` estimate, calibrates ratio), `requestFailed` (counts request if it reached the provider; skips if never left computer), `rateLimited` (empties named bucket or marks cooling), `providerReport` (reconciles & records `drift`).
   - Cancelled stream counts 1 request + estimated received tokens; retries count separately; `completion` tracked separately from `chat`.
4. **Shared-limit key groups (`key_groups`):**
   - Group usage counted **once** across member keys in Level 1 totals and router ranking.
   - Auto-detection proposes groups (`confirmed: 0`) when key B's remaining count drops after a call on key A (or OpenRouter owner hint matches); user confirms/declines (Q6). Manual grouping (`Same account as…`) supported.
5. **Gateway integration (`packages/gateway/src/router.ts`):**
   - Optional `limitTracker` hook object passed from Core (keeps `@athanga/gateway` DB-free!).
   - Forwards response headers, usage blocks (sets `stream_options: { include_usage: true }` where supported), request kind, cancellations, and retries.
   - **Ranking rule (§5.9):** effective requests → effective tokens (highest first), unknown limits last, estimates discounted to **90%**, skip keys at `0` requests or below estimated input tokens, prefer provider-reported numbers on tie, count shared groups once.
   - Optional **`Use free models only`** setting (`keys.freeModelsOnly`, default **OFF**, Q4).
   - `gateway.status()` stays a thin wrapper over existing + tracker fields (`F-09`).
6. **Model catalog refresh (`keys.refreshModels`):**
   - Fetches provider `/models` endpoint (OpenAI-compatible & OpenRouter zero-price / `:free` detection), merges with catalog; new unclassified models appear as `unknown`.
7. **New `keys` namespace & `keys` stream (throttled 1/s per key):**
   - `keys.overview`, `keys.details`, `keys.refresh` (reads OpenRouter `/api/v1/key`), `keys.setLimits`, `keys.setGroup`, `keys.confirmGroup`, `keys.setTier`, `keys.refreshModels`, `keys.getSettings`, `keys.setFreeOnly`.
   - Zero full secrets ever returned (last 4 chars only).

### Checkpoint B: 3-Level Monochrome UI (`KeysApiDetailsPanel.tsx`)
8. **Keep BOTH tabs (Q1):** Existing **`Keys & providers`** tab stays untouched AND a new **`Keys & API details`** tab is added right beside it until review/completion.
9. **3-level drill-down (plain black-and-white, status in words only):**
   - **Level 1 (Providers):** active keys, tightest known limit left across groups, status, global **Use free models only** switch (OFF default), `[Refresh all]`, `[Add key]`.
   - **Level 2 (Provider open):** keys with order, label, `..last4`, added date, status, left now, `Numbers from`, shared-group banner + confirm/decline prompt for proposed groups.
   - **Level 3 (Key open):** right-now running requests, tightest-first limits table, traffic table (last hour, today, **last 24 h by hour** plain table, Q5), models table (`N available, M free`, context, RPM/TPM/TPD left, today sent/received), **Edit limits**, **Set tier**, **Change group**, **Refresh models** dialogs.
10. **OpenRouter polling (Q3):** While the page is open, polls `keys.refresh` for active OpenRouter keys every **5 minutes**.
11. **Live updates:** Subscribes to `keys` stream (resubscribes on Core restart).

### Tests
- Extend `@athanga/fake-provider` with modes: Groq headers, OpenAI headers, no headers, mock OpenRouter `/api/v1/key`, and 429 with/without reset.
- Unit + integration tests (`packages/core/test/ac1-limit-tracker.test.ts` + `packages/gateway/test/gateway.test.ts` + `apps/desktop/test/ac1-panel.test.ts`):
  - Rolling windows exact counts; UTC midnight & Pacific midnight resets **including DST spring-forward / fall-back**
  - Header duration/timestamp parser (`7.66s`, `2m59.56s`, ISO, numbers)
  - Groq RPD/TPM special header mapping
  - Provider reading overrides estimate & stores `drift`
  - Shared-limit group detection (proposed, not silent), single-counting in Level 1 & router
  - Restart rebuilds exact counts from `usage` + unexpired `limit_reports`
  - Streaming, cancel, retry, and `completion` counting rules
  - Key with no known limit still shows traffic & `"No limit known"`
  - Router skips empty keys, discounts estimates to 90%, ranks per §5.9, respects `freeModelsOnly`
  - Screen never receives a full saved key

**Explicitly NOT included:**
- Charts/graphs (deferred per Q5 — plain 24 h hourly table for v1).
- Removing the existing `KeysPanel` tab (kept side-by-side per Q1).
- Modifying `WP-17` agent runtime or starting `WP-18`.

---

## B. Decisions Made (all Q0–Q6 answers)

| Q | Answer |
|---|---|
| Q0 | Merge `wp-17-agent-runtime` → `main` first, build `AC-1` on top with **Migration 9**. |
| Q1 | **Keep both** `Keys & providers` and `Keys & API details` tabs until reviewed after completion. |
| Q2 | Allow typed-in manual limits (`Set by you`). |
| Q3 | Poll OpenRouter `GET /api/v1/key` every **5 minutes** while page is open & key in use. |
| Q4 | Global **`Use free models only`** switch (default **OFF**). |
| Q5 | Plain hourly table for the last 24 hours (no charts in v1). |
| Q6 | Auto-detected shared-limit groups are **proposed for confirmation** (never grouped silently). |

---

## C. Files

**To update (shared & DB & gateway):**
- `packages/shared/src/contracts/namespaces.ts` — add `keys: 'M5'`.
- `packages/shared/src/contracts/events.ts` — add `'keys'` to `STATIC_STREAM_NAMES`.
- `packages/core/src/db/migrations.ts` — Migration 9 (additive `usage` + `provider_keys` cols, new `key_groups` + `limit_reports`).
- `packages/core/src/db/repositories.ts` — extend `ProviderKeysRepo` (`groupId`, `tier`, `limitOverrides`) and `UsageRepo` (`tokensEstimated`, `requestKind`, window queries, 24 h hourly buckets).
- `packages/gateway/src/types.ts` & `packages/gateway/src/router.ts` — add optional `limitTracker` hooks, `responseHeaders` forwarding, `freeModelsOnly` filter, and §5.9 ranking/skip rules.
- `packages/fake-provider/src/` — add header modes (Groq, OpenAI, none, 429 w/ & w/o reset) + mock `GET /api/v1/key` & `GET /models`.

**To create (`packages/core/src/keys/` + service):**
- `packages/core/src/keys/types.ts` — bucket, group, override, overview/details types.
- `packages/core/src/keys/time-windows.ts` — `Intl.DateTimeFormat` UTC/Pacific DST-aware reset helpers + duration/timestamp header parser.
- `packages/core/src/keys/profiles.ts` — Groq, OpenAI, Anthropic, OpenRouter, Gemini, Custom limit parsers + OpenRouter `/api/v1/key` fetcher.
- `packages/core/src/keys/repositories.ts` — `KeyGroupsRepo` & `LimitReportsRepo`.
- `packages/core/src/keys/limit-tracker.ts` — `LimitTracker` engine (reservations, reconciliation, drift, calibration, group detection, rebuild from `usage`, throttled `keys` stream).
- `packages/core/src/keys/index.ts` — barrel exports.
- `packages/core/src/services/keys.ts` — `KeysService` (`keys.*` RPC namespace).

**To create / modify (Desktop UI & wiring):**
- `packages/core/src/host.ts` & `packages/core/src/index.ts` — wire `LimitTracker`, `KeysService`, gateway hooks, `keys` stream, rebuild on startup.
- `apps/desktop/src/renderer/src/components/KeysApiDetailsPanel.tsx` — 3-level monochrome UI + dialogs + 5-min OpenRouter poll.
- `apps/desktop/src/renderer/src/App.tsx` — add `Keys & API details` tab (keeping `Keys & providers`), subscribe to `keys` stream.

**To create / update (tests):**
- `packages/core/test/db.test.ts` — bump schema version `8 → 9`, assert `key_groups` & `limit_reports`, synthetic `9 → 10`.
- `packages/core/test/ac1-limit-tracker.test.ts` — full Core/fake-provider suite.
- `apps/desktop/test/ac1-panel.test.ts` — `renderToStaticMarkup` tests for all 3 levels, plain text status words, no full key in DOM.

---

## D. Build Order (two checkpoints)

**Checkpoint A (Core engine — pause and report after passing!):**
1. Branch `ac-1-keys-api-details` from `main`; add `keys` namespace & stream; add Migration 9 + repos; update `db.test.ts`.
2. Build `time-windows.ts` & `profiles.ts` (DST-safe resets, duration/timestamp parsing, all 6 profiles).
3. Build `LimitTracker` + `KeyGroupsRepo` + `LimitReportsRepo`.
4. Extend `ModelGateway` (`limitTracker` hooks, `responseHeaders`, `freeModelsOnly`, §5.9 ranking/skipping) + `fake-provider` modes.
5. Build `KeysService` (`keys.*`) + wire in `CoreHost`.
6. Write & run `ac1-limit-tracker.test.ts` + full `typecheck`/`lint`/`build`/`vitest`. **Report Checkpoint A.**

**Checkpoint B (UI — after Checkpoint A check):**
7. Build `KeysApiDetailsPanel.tsx` (3 levels, 24 h hourly table, Edit limits/tier/group/Refresh models dialogs, 5-min OpenRouter poll, live `keys` stream).
8. Add `Keys & API details` tab in `App.tsx` (keeping `Keys & providers` per Q1) + `ac1-panel.test.ts`.
9. Verify Prettier, `typecheck`, `lint`, `build`, full Vitest suite, and Electron smoke check.
10. Update `PROGRESS.md` & `DECISIONS.md`, commit, tag `ac-1-done`, present §2.6 Completion Report.

---

## E. Definition of Done

- [x] Both Checkpoint A and Checkpoint B reported and approved.
- [x] Every test listed in §A passes (incl. DST resets, Groq RPD/TPM, drift, shared-group single counting, rebuild from `usage`, router ranking, zero full keys in DOM).
- [x] Level 1 shows active keys and tightest remaining limit without opening anything.
- [x] Request-only providers still show token traffic with `"no token limit known"`.
- [x] Existing `Keys & providers` tab remains intact alongside `Keys & API details`.

---

## F. Request

**Gate 2:** Do you approve [AC-1-keys-and-api-details.md](file:///c:/Athanga/DOCS/plans/AC-1-keys-and-api-details.md) to begin **Checkpoint A**?
