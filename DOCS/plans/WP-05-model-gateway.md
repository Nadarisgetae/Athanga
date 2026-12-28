# IMPLEMENTATION PLAN: WP-05 · M5 Model Gateway

Status: **WAITING GATE 2** (do not build until approved)
Date: 2026-12-26
Branch (once approved): `wp-05-model-gateway`

---

## A. GOAL AND SCOPE

**Included:**
- Tiny backwards-compatible contract update (**`CR-006`**) in `@athanga/shared`:
  - Add optional `{ type: 'reasoning', delta: string }` event variant to `gatewayEventSchema` for thinking/reasoning models (Gemini, Anthropic, DeepSeek, Grok, etc.).
- Create **`packages/gateway`** (`@athanga/gateway`, zero Electron imports) built around the **3-layer Universal Dialect Architecture** using plain `fetch` + shared SSE parser:
  1. **Layer 1 — Canonical Internal Schema:** `CanonicalRequest` (`model`, `system?`, `messages` with typed parts + opaque `providerMeta` for vendor round-trips like Gemini `extra_content.google.thought_signature` and Anthropic thinking signatures, `tools?`, `temperature?`, `maxOutputTokens?`, `reasoningEffort?`, `responseFormat?`), `CanonicalStreamEvent` (`start`, `text`, `reasoning`, `toolCall`, `usage`, `done`, `error`).
  2. **Layer 2 — 4 Pure Dialect Translators** (zero I/O; each exposes `toProviderRequest(req, ctx)` and `createStreamDecoder()` with `push(sseEvent)` + `flush()` so split tool-call JSON fragments assemble cleanly):
     - **`openai-chat`** (covers OpenRouter, Groq, xAI Grok, Mistral, Cohere v2 compat, DeepSeek, Together, Gemini OpenAI-compat; capability flags handle `supportsDeveloperRole`, `requiresStrictJsonSchema`, `maxTokensField`, `supportsStreamUsage`, `preserveToolCallMeta`).
     - **`anthropic-messages`** (top-level `system`, `x-api-key` + `anthropic-version`, `tool_use`/`tool_result`, `content_block_start/delta/stop`).
     - **`gemini-native`** (`streamGenerateContent?alt=sse`, `x-goog-api-key`, `contents[]`/`parts[]`, `functionCall`/`functionResponse`, native `thoughtSignature` preservation).
     - **`custom-http`** (user-mapped JSON/SSE URL, headers, body template, and dot-path extraction for text/usage/done).
     - Clean `DialectPlugin` registry interface so future adapters (e.g., native AWS Bedrock) plug in without changing the router.
  3. **Layer 3 — Editable Provider Registry & Model Catalog:**
     - Config map of built-in providers (`groq`, `openrouter`, `gemini`, `gemini-native`, `anthropic`, `xai`, `mistral`, `cohere`) with `{ dialect, defaultBaseUrl, authStrategy, capabilities, privacyNote, termsUrl }`.
     - Editable model catalog JSON (`packages/gateway/data/catalog.json`) using Master Plan §5.7 schema (seeded with verified current models/limits; response headers & real errors always override).
- **Shared SSE transport (`streamSse()`):** plain `fetch`, arbitrary TCP chunk boundary handling (`\r\n`, multi-line `data:`, `[DONE]`), combined `AbortSignal`, **20 s first-byte timeout**, **15 s stall timeout**, HTTP status + rate-limit header capture (`retry-after`, `x-ratelimit-remaining-*`, reset headers).
- **Pool, Router & Failure Handling (`CR-002`):**
  - Pulls enabled keys from `VaultStore.getSecret(keyId)` (`WP-04`) — keys never leave Core and are sent strictly to their own provider's `baseUrl`.
  - Enforces **`https://` only** (loopback `http://127.0.0.1` permitted only when `allowLoopbackForTests: true`).
  - Filters candidates by `purposes` (`chat` / `completion`), features (`tools`, `vision`, `contextTokens`, `json`, `fim`), task quality floors (`fast`/`summarize` → `basic`, `code` → `good`, `plan` → `best`), and cooldowns.
  - **`CR-002` retries:** **3 retries (4 attempts, 1 s / 2 s / 4 s)** on **every failure type** (including `429`, timeouts, mid-stream cuts, server errors, `daily_limit`, and `401`) before switching.
  - On `401` after 3 retries: **NEVER permanently disables the key** (`enabled` stays `1` in SQLite). Places that key alone into temporary **`auth_paused`** cooldown (**15 minutes**, cleared automatically on expiry, successful `providers.test`, key edit, or restart).
  - Switch order: **3 retries on current key → same model on another key/provider → next suitable model ranked by remaining requests, then remaining tokens (unknown limits last)**.
  - Broken mid-stream reply emits `retry` + `reset` (discarding partial text) and restarts cleanly.
  - **`maxTotalWait`** default **5 minutes** → returns `ALL_PROVIDERS_FAILED` listing everything tried and the earliest cooldown expiry (`F-38`).
  - Short circuit-breaker cooldown for repeated non-auth failures (default 3 min).
- **Tool-call repair (`jsonrepair` + `ajv`):**
  - Validates tool-call arguments against tool JSON Schema (`F-17`).
  - Attempts deterministic JSON repair via `jsonrepair`.
  - If still invalid, sends one repair request to the model with the schema error; if still invalid, rejects cleanly as an error event (never executes tools).
- **Usage ledger & status:**
  - Writes every attempt (including failures) to SQLite `usage` table (`key_id`, `provider_id`, `model`, `input_tokens`, `output_tokens`, `attempt`, `outcome`, `latency_ms`, `created_at` — `F-35`).
  - `gateway.status()` returns per-key state (`ready | cooling | auth_paused | disabled`), remaining requests/tokens (and whether `reported` or `estimated`), and `cooldownUntil` (`F-09`).
- **FIM completion endpoint:**
  - `gateway.complete({ prefix, suffix, fileName?, language?, signal })` using **`completion`-purpose keys only**, `fim`-capable models, **2 s drop timeout, zero retries** (used later by `WP-24`).
- **Core RPC services (`providers.*` + `gateway.*`, owner `M5`):**
  - `providers.list`, `providers.add` (`https://` only), `providers.remove`, `providers.test` (checks chat, streaming, tool calls; clears `auth_paused` on success).
  - `gateway.status`, `gateway.catalog` (read/reload editable catalog).
  - `ProvidersRepo` & `UsageRepo` in `packages/core/src/db/repositories.ts`.
- **Three internal checkpoints** with tests + CLI demo script against `@athanga/fake-provider`:
  - **5.1:** Canonical schema, `streamSse()`, `openai-chat` dialect (with `thought_signature` preservation), `gateway.chat` single-provider retries/timeouts/cancel, CLI script.
  - **5.2:** Model catalog, provider registry, pool/routing/cooldowns/`auth_paused`, `reset` mid-stream retry, `maxTotalWait`, `jsonrepair`+`ajv` tool-call repair, `usage` ledger, `gateway.status()`, `gateway.complete()`.
  - **5.3:** `anthropic-messages`, `gemini-native`, `custom-http` dialects, plugin slot, `providers.*` & `gateway.*` RPC services wired into `CoreHost`, full test suite + optional live-key manual check command.

**Explicitly NOT included:**
- No native AWS Bedrock (SigV4 + binary eventstream) — deferred behind `DialectPlugin` slot.
- No local models (`http://localhost` / Ollama) — remote `https://` only per §1.3 (test loopback flag strictly for `fake-provider`).
- No `license.canRun()` or `LICENSE_INVALID` (`CR-004`).
- No `Keys & Models` Settings UI (`WP-06`).
- No `Context engine` (`WP-07`) — caller passes `build(model)` callback.
- No tool execution (`WP-11`).
- No `openai` or `@anthropic-ai/sdk` packages (plain `fetch` across all dialects).

---

## B. DECISIONS MADE

- **3-layer Universal Dialect Architecture** (confirmed Gate 1).
- **Bad key (`401`):** 3 retries, then **temporary `auth_paused` (15 min)** — never permanently disables key.
- **Retries (`CR-002`):** 3 retries (4 attempts, 1 s / 2 s / 4 s) on **every failure type**, including daily limits.
- **Timeouts:** `20 s` first-byte, `15 s` stall, `5 min` `maxTotalWait`.
- **Quality floors (§5.7):** `fast`/`summarize` → `basic`, `code` → `good`, `plan` → `best`.
- **Security:** `https://` only (test-only loopback flag for `fake-provider`); keys bound strictly to their own provider URL.
- **Pinned dependencies (verified `registry.npmjs.org`, cutoff `2026-12-12`):**
  - `jsonrepair`: `3.15.0` (2026-07-03, ISC)
  - `ajv`: `8.20.0` (2026-04-24, MIT)

---

## C. FILES

### Shared contract (`CR-006`)
- `packages/shared/src/contracts/events.ts` — add `{ type: 'reasoning', delta: string }` to `gatewayEventSchema`.
- `packages/shared/test/contracts.test.ts` — test `reasoning` event variant.
- `DECISIONS.md` — record `CR-006`, `WP-05` tech checks (`jsonrepair`, `ajv`, plain `fetch` vs SDKs), and Bedrock deferral.

### Core DB repos (`packages/core`)
- `packages/core/src/db/repositories.ts` — add `ProvidersRepo` and `UsageRepo` (using existing Migration 1 `providers` & `usage` tables — no schema migration needed!).
- `packages/core/src/index.ts` — export `ProvidersRepo`, `UsageRepo`.

### New `packages/gateway` (`@athanga/gateway`, zero Electron imports)
- `packages/gateway/package.json` — deps: `@athanga/shared`, `jsonrepair@3.15.0`, `ajv@8.20.0`, `zod@4.6.7`.
- `packages/gateway/tsconfig.json` — extends `../../tsconfig.base.json`.
- `packages/gateway/data/catalog.json` — editable seed catalog (Groq, OpenRouter, Gemini, Anthropic, xAI, Mistral, Cohere).
- `packages/gateway/src/types.ts` — `CanonicalRequest`, `CanonicalMessage`, `CanonicalPart` (`providerMeta?`), `CanonicalStreamEvent`, `ProviderConfig`, `DialectTranslator`, `DialectCapabilities`, `GatewayStatusEntry`, `ChatOptions`, `CompleteOptions`.
- `packages/gateway/src/sse.ts` — shared `streamSse()` helper (`fetch`, first-byte & stall timers, `AbortSignal`, CRLF/chunk-safe SSE parser, rate-limit header extractor).
- `packages/gateway/src/dialects/openai-chat.ts` — `openai-chat` translator (preserves `extra_content.google.thought_signature`, handles `supportsDeveloperRole`, `maxTokensField`, split tool-call chunks).
- `packages/gateway/src/dialects/anthropic-messages.ts` — `anthropic-messages` translator.
- `packages/gateway/src/dialects/gemini-native.ts` — `gemini-native` translator (preserves `thoughtSignature`).
- `packages/gateway/src/dialects/custom-http.ts` — `custom-http` mapped translator + dot-path reader.
- `packages/gateway/src/dialects/index.ts` — dialect registry + `registerDialect()` plugin hook.
- `packages/gateway/src/registry.ts` — built-in Provider Registry config map + `https://` URL validator + privacy/terms notes.
- `packages/gateway/src/catalog.ts` — loads & validates `catalog.json`, supports runtime reload & quality-floor comparison.
- `packages/gateway/src/tool-repair.ts` — `ajv` validation + `jsonrepair` fixer.
- `packages/gateway/src/router.ts` — `ModelGateway` (`chat`, `complete`, `status`, `clearKeyPause`, pool ranking, `CR-002` retries, `auth_paused` 15 min, `reset` mid-stream retry, circuit breaker, `maxTotalWait`, single-turn tool-call repair, `usage` recording).
- `packages/gateway/src/index.ts` — barrel exports.
- `packages/gateway/scripts/demo-fake.mjs` — CLI demo script running `ModelGateway` against `@athanga/fake-provider`.
- `packages/gateway/test/dialects.test.ts` — pure translator tests (all 4 dialects + Gemini `thought_signature` round-trip + split tool-call chunk assembly).
- `packages/gateway/test/sse.test.ts` — CRLF, chunk splitting, first-byte timeout, stall timeout, abort, header extraction.
- `packages/gateway/test/tool-repair.test.ts` — valid args, `jsonrepair` fixes, unfixable schema mismatch.
- `packages/gateway/test/gateway.test.ts` — full router tests against `@athanga/fake-provider` (3 fake providers, 429 switch, silent 3 retries then switch, cut mid-stream `reset` + restart, daily limit 3 retries then switch, `401` 3 retries then temporary `auth_paused` cleared by test/expiry, same-model-elsewhere priority, ranking by remaining limits, quality floor, `maxTotalWait`, tool-call repair prompt once, cancel stops fetch & retry waits, `usage` rows logged, `gateway.status()`, `gateway.complete()` 2 s no-retry FIM).

### Core wiring (`packages/core`)
- `packages/core/src/services/gateway.ts` — `GatewayService` exposing `providers.list/add/remove/test`, `gateway.status`, `gateway.catalog` (owners: `M5`), enforcing `https://` only and binding keys strictly to their provider host.
- `packages/core/src/host.ts` — initialize `ModelGateway` + `GatewayService` in `onPaths` using `VaultStore.getSecret`, `ProvidersRepo`, `UsageRepo`, and `Redactor`.
- `packages/core/package.json` — add `@athanga/gateway: workspace:*`.

*(Note: `apps/desktop` needs no new UI in `WP-05` — the Settings UI for keys & models arrives in `WP-06`!)*

---

## D. TASK LIST

### Checkpoint 5.1 — Single OpenAI-compatible dialect & SSE core
1. **Apply `CR-006`, add `ProvidersRepo`/`UsageRepo`, scaffold `packages/gateway` & install `jsonrepair` + `ajv`** *(medium)*
   - Verify: `pnpm install && pnpm audit` (confirm 0 new advisories in `jsonrepair`/`ajv`), `@athanga/shared` & `@athanga/core` typecheck pass.
2. **Build `types.ts`, `sse.ts`, and `dialects/openai-chat.ts` + tests** *(large)*
   - Verify: `pnpm test packages/gateway/test/sse.test.ts packages/gateway/test/dialects.test.ts` passes (including `thought_signature` round-trip & split tool-call args).

### Checkpoint 5.2 — Pool, Router, `CR-002` retries, `auth_paused`, tool repair, usage, FIM
3. **Build `registry.ts`, `catalog.ts`, `tool-repair.ts`, and `data/catalog.json`** *(medium)*
   - Verify: `pnpm test packages/gateway/test/tool-repair.test.ts` passes.
4. **Build `router.ts` (`ModelGateway`: `chat`, `complete`, `status`) + comprehensive `gateway.test.ts` + `demo-fake.mjs`** *(large)*
   - Verify: `pnpm test packages/gateway/test/gateway.test.ts` passes every failure/failover/repair/`auth_paused`/`usage`/`complete` case against `@athanga/fake-provider`. Pause & report Checkpoint 5.2.

### Checkpoint 5.3 — Remaining dialects, `GatewayService` & Core wiring
5. **Build `anthropic-messages.ts`, `gemini-native.ts`, `custom-http.ts`, and `dialects/index.ts` plugin hook + tests** *(large)*
   - Verify: `pnpm test packages/gateway/test/dialects.test.ts` passes all 4 dialects.
6. **Build `GatewayService` (`providers.*`, `gateway.*`) in `packages/core` & wire into `CoreHost`** *(medium)*
   - Verify: `pnpm typecheck`, `pnpm lint`, `pnpm build`, `pnpm test`, `pnpm --filter @athanga/desktop smoke` all pass.
7. **Close `WP-05`** *(small)*
   - Verify: run `demo-fake.mjs`, update `PROGRESS.md`, commit, tag `wp-05-done`, present Completion Report.

---

## E. INTERFACES

### RPC methods (owner: `M5`)
- `providers.list`: `{}` → `{ providers: ProviderSummary[] }` (includes built-in registry metadata, privacy note, terms URL)
- `providers.add`: `{ id, name, dialect, baseUrl, authHeader?, customMapping?, capabilities? }` → `ProviderSummary` (`https://` only)
- `providers.remove`: `{ id }` → `{ ok: true }`
- `providers.test`: `{ providerId, keyId? }` → `{ ok, chat, streaming, tools, latencyMs, error? }` (clears `auth_paused` on success)
- `gateway.status`: `{}` → `{ keys: GatewayStatusEntry[] }` (per key: state, remaining RPM/RPD/TPM/TPD, `source: 'reported' | 'estimated'`, `cooldownUntil`)
- `gateway.catalog`: `{ reload?: boolean }` → `{ models: ModelCatalogEntry[] }`

### Internal Core API (used by `WP-06`, `WP-07`, `WP-08`, `WP-17`, `WP-24`)
- `gateway.chat(options: ChatOptions): AsyncIterable<GatewayEvent>`
- `gateway.complete(options: CompleteOptions): Promise<{ text: string; model: string; provider: string } | null>`

---

## F. TESTS

- All normal tests run locally against **`@athanga/fake-provider`** (zero real API keys, zero quota!).
- Required assertions:
  - 3 fake providers work with the exact same `CanonicalRequest`.
  - `429` with `Retry-After` retries 3 times then switches without caller intervention.
  - Silent provider hits first-byte timeout, retries exactly 3 times, then switches.
  - Cut mid-stream reply emits `retry` + `reset`, discards partial text, restarts cleanly.
  - Daily limit retries 3 times (`CR-002`) then switches to same model elsewhere.
  - `401` retries 3 times then marks that key alone **`auth_paused`** (15 min, `enabled` stays `1`), cleared by `clearKeyPause` / successful `test`.
  - Switch order: same model on another key/provider → next suitable model ranked by remaining requests, then remaining tokens (unknown last).
  - Quality floor enforced (`plan` never drops to `basic`).
  - `maxTotalWait` aborts and returns `ALL_PROVIDERS_FAILED` listing attempts + earliest cooldown.
  - Broken tool call repaired by `jsonrepair` OR one repair turn OR rejected cleanly.
  - Cancel aborts active `fetch` and pending retry backoff immediately.
  - `usage` ledger records every attempt (including failures) with `key_id`, `attempt`, `outcome`, `latency_ms`.
  - `gateway.status()` reflects live cooldowns and reported/estimated limits.
  - `gateway.complete()` uses `completion` keys only, drops silently after 2 s, never retries.
  - All 4 dialects (`openai-chat`, `anthropic-messages`, `gemini-native`, `custom-http`) + Gemini `thought_signature` round-trip + split tool-call chunk assembly.
  - `https://` enforcement rejects `http://` (outside test loopback flag).

---

## G. SECURITY CHECKS

- Rule 3.2 #3/#4: API keys decrypted in memory only from `VaultStore.getSecret()`, registered with `Redactor`, never logged or returned in RPC/events/errors.
- Keys bound strictly to their own provider `baseUrl` — never forwarded to another host or redirect target (`redirect: 'error'` on `fetch`!).
- `providers.add` allows `https://` only (SSRF guard).
- Third-party provider error messages redacted and treated as plain text.
- Zero SDK bloat; `jsonrepair` (ISC) and `ajv` (MIT) pinned exact (>14 days old).

---

## H. DEFINITION OF DONE

- [ ] All 3 checkpoints completed and tested.
- [ ] All 4 dialects (`openai-chat`, `anthropic-messages`, `gemini-native`, `custom-http`) pass unit tests + `DialectPlugin` slot exists.
- [ ] Every router/failover/repair/`auth_paused`/`CR-002`/`usage`/`complete` test passes against `@athanga/fake-provider`.
- [ ] `providers.add/list/remove/test` and `gateway.status/catalog` wired into `CoreHost`.
- [ ] No secret appears in logs, errors, `usage`, or events; `redirect: 'error'` enforced.
- [ ] `pnpm typecheck`, `pnpm lint`, `pnpm build`, `pnpm test`, `pnpm --filter @athanga/desktop smoke`, and `demo-fake.mjs` all pass.
- [ ] Universal DoD (§2.9) checked, `PROGRESS.md` & `DECISIONS.md` updated, Completion Report shown, tagged `wp-05-done`.

---

## I. HOW YOU CAN TRY IT

In PowerShell from `c:\Athanga`:

```powershell
pnpm test packages/gateway/test/
node packages/gateway/scripts/demo-fake.mjs
```

Expected: `demo-fake.mjs` starts local `@athanga/fake-provider` servers and prints streaming text, a `429` retry sequence, a mid-stream `reset` restart, automatic failover, and the resulting `gateway.status()` / `usage` summary — using zero real quota.

*(Optional manual live test with your own key can also be run once `WP-06` adds the Keys & Models screen, or via a small env-only one-liner.)*

---

## J. RISKS AND OPEN POINTS

1. **Wait time on `CR-002`:** 3 retries × 20 s on a silent provider is ~87 s before switching; `maxTotalWait` (5 min) and instant `AbortSignal` prevent endless waits.
2. **Free-tier catalog drift:** `data/catalog.json` is an editable seed; live headers/errors override limits at runtime.
3. **One small circularity check:** `packages/core` imports `@athanga/gateway` (not vice versa). `ModelGateway` receives small interfaces (`getSecret`, `listKeys`, `getProvider`, `recordUsage`, `listUsage`) so `packages/gateway` has zero dependency on `packages/core` or SQLite!

---

## K. REQUEST (Gate 2)

Do you approve this plan (`DOCS/plans/WP-05-model-gateway.md`), or what would you like changed?
