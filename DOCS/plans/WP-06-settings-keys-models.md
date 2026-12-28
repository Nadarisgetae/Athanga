# IMPLEMENTATION PLAN: WP-06 · M23-A Settings: Keys and Models screens

Status: **WAITING GATE 2** (do not build until approved)
Date: 2026-12-28
Branch (once approved): `wp-06-settings-keys-models`

---

## A. GOAL AND SCOPE

**Included:**
- **Two-column plain black-and-white Settings shell** in `apps/desktop/src/renderer/src/`:
  - **Left nav:** `Keys & providers`, `Models`, `System test` (keeps `Ping` / `Countdown` / `Cancel` / `Threads` / `Pick folder` accessible while we build `WP-07`–`WP-08`).
  - **Right pane:** active section form.
- **Keys & providers screen:**
  - Add key form: built-in or user-added provider selector (displays provider `privacyNote` + clickable `https://` `termsUrl` via `window.athangaShell.openExternal`), `label`, `type="password"` key box (cleared immediately in `finally`, `F-40`), `purposes` checkboxes (`chat` default on, `completion` optional), **Add** and **Test**.
  - Notice shown when adding a second key for the same provider reminding that some providers share limits org-wide or restrict multi-account use.
  - Saved keys table: `Order`, `Provider`, `Label`, `..last4`, `Purposes`, `Status` (`ready | cooling | auth_paused | disabled | needs re-entry`), `Left` (remaining requests/tokens + `reported | estimated | unknown`), actions: **Up**, **Down**, **Test** (with optional model ID input when provider isn't in `catalog.json`), **Enable / Disable**, **Delete** (plain confirmation naming what stops working).
  - Collapsible **Add custom provider** form (`id`, `name`, `dialect`: `openai-chat | anthropic-messages | gemini-native | custom-http`, HTTPS `baseUrl`, `authStrategy`, optional custom header/prefix & dot-path mapping) + **Remove** for user-added providers (with confirm).
  - Password-vault setup/unlock/reset box shown **only** when `vaultStatus.backend === 'password'` (never shown on Windows DPAPI / macOS Keychain / Linux with a real keyring).
- **Models screen:**
  - First-priority model dropdown for each task (`plan`, `code`, `fast`, `summarize`) listing **ALL catalog models** (`provider/model`). If the chosen model is below the task's quality floor (`fast`/`summarize`: `basic`, `code`: `good`, `plan`: `best`), **show a plain inline warning — do NOT hide the model**.
  - Retry & timeout settings with defaults shown, strict validation ranges, and a **Reset** button per setting:
    - `gateway.retries`: integer `0`–`10` (default `3`)
    - `gateway.firstByteTimeoutMs`: integer `1000`–`120000` ms (default `20000` = 20 s)
    - `gateway.stallTimeoutMs`: integer `1000`–`120000` ms (default `15000` = 15 s)
    - `gateway.maxTotalWaitMs`: integer `5000`–`1800000` ms (default `300000` = 5 min)
  - Changes apply **live to `ModelGateway` without restarting Core**.
- **3-step First-start guide** (shown when zero keys are saved):
  1. Add a key
  2. Press **Test**
  3. Pick a first-priority model
- **Minimal Core extensions:**
  - `ProviderKeysRepo.setEnabled(id, enabled)` and `ProviderKeysRepo.reorder(orderedIds)`.
  - `VaultStore.setEnabled(keyId, enabled)` and `VaultStore.reorder(orderedKeyIds)`.
  - `VaultService`: RPC `vault.setEnabled` and `vault.reorder` (owner `M4`).
  - `ModelGateway.updateRuntimeConfig(partial)` + `gateway.getConfig` / `gateway.setConfig` RPC (owner `M5`) persisting to existing `settings` table keys and validating ranges strictly (`INVALID_PARAMS` on out-of-range values).
  - Also load saved gateway config & `models.priority` from `settings` on `CoreHost.onPaths` startup so settings survive restart!
- **Record `CR-007` in `DECISIONS.md`:** `vault.setEnabled`, `vault.reorder`, new `settings` keys, `System test` tab, and "no Zustand yet" decision.

**Explicitly NOT included:**
- No `Chat` UI (`WP-08`).
- No `Extensions`, `Scopes`, or `Permissions` tabs (`WP-15`).
- No `Usage` or `General` tabs (`WP-30`).
- No `zustand` or any new npm packages.
- No visual polish/themes/animations (strictly black-and-white §3.3).

---

## B. DECISIONS MADE

- **Condition 1 (all models shown):** Dropdown lists every model in `gateway.catalog`; models below `TASK_QUALITY_FLOOR[task]` show a clear inline warning (never hidden).
- **Condition 2 (password vault provenance):** Came directly from the user's `WP-04` keyring design message (*"Linux without a keyring uses a vault password, with scrypt + AES-256-GCM"*), approved in `DOCS/plans/WP-04-key-vault.md` at `WP-04` Gate 2 (`yes continue`). On Windows/macOS/Linux-with-keyring, async `safeStorage` is used automatically and no password prompt appears.
- **Condition 3 (validation ranges + live apply test):** Strict Core validation (`retries: 0..10`, `firstByteTimeoutMs: 1000..120000`, `stallTimeoutMs: 1000..120000`, `maxTotalWaitMs: 5000..1800000`) + unit test proving `gateway.setConfig` updates `ModelGateway` live without restarting Core!
- **Condition 4 (`DECISIONS.md`):** Recorded as **`CR-007`** in Task 1 (`vault.setEnabled`, `vault.reorder`, `settings` keys, `System test` tab, no Zustand yet).
- **Condition 5 (first-start guide):** Exactly 3 steps: add a key, test it, pick a model.
- **Zero new npm dependencies** (plain React state + hooks; revisit `zustand@5.1.0` if multi-screen shared state grows in `WP-08` / `WP-23`).

---

## C. FILES

### Updated packages (`packages/gateway`, `packages/core`)
- `packages/gateway/src/types.ts` — add `GatewayRuntimeConfig` interface (`priorityModels`, `retries`, `firstByteTimeoutMs`, `stallTimeoutMs`, `maxTotalWaitMs`).
- `packages/gateway/src/router.ts` — change timeout/retry/priority fields from `readonly` to mutable and add `getRuntimeConfig()` + `updateRuntimeConfig(partial)` (live apply without restart!).
- `packages/core/src/db/repositories.ts` — add `ProviderKeysRepo.setEnabled(id, enabled)` and `ProviderKeysRepo.reorder(orderedIds)`.
- `packages/core/src/vault/vault-store.ts` — add `VaultStore.setEnabled(keyId, enabled)` and `VaultStore.reorder(orderedKeyIds)`.
- `packages/core/src/services/vault.ts` — register `vault.setEnabled` and `vault.reorder` (owner `M4`).
- `packages/core/src/services/gateway.ts` — add `gateway.getConfig` / `gateway.setConfig` (owner `M5`) backed by `SettingsRepo`, strict Zod range validation, live `gateway.updateRuntimeConfig(...)` call.
- `packages/core/src/host.ts` — load saved gateway config + `models.priority` from `SettingsRepo` during `onPaths` startup.
- `packages/core/test/gateway-settings.test.ts` — unit tests for `vault.setEnabled`, `vault.reorder`, out-of-range rejection (`INVALID_PARAMS`), persistence across Core restart, and **live apply without restart** (changing `retries` from `3` → `1` against `@athanga/fake-provider` immediately changes attempt count from `4` → `2`!).

### Updated desktop renderer (`apps/desktop`)
- `apps/desktop/src/renderer/src/components/KeysPanel.tsx` — Keys & providers form, saved-keys table (Up/Down/Test/Enable/Disable/Delete), multi-key provider notice, collapsible Add custom provider form, password-vault box (when `backend === 'password'`), 3-step first-start guide banner.
- `apps/desktop/src/renderer/src/components/ModelsPanel.tsx` — first-priority dropdowns (all models + inline below-floor warning), retry/timeout inputs with defaults, ranges, validation messages, and Reset buttons.
- `apps/desktop/src/renderer/src/App.tsx` — clean two-column Settings shell (`Keys & providers` | `Models` | `System test`) keeping Ping/Countdown/Threads/Pick folder intact in `System test`.
- `apps/desktop/src/renderer/src/styles.css` — minimal black-and-white two-column layout + plain table styling (no gradients, shadows, animations).
- `apps/desktop/src/renderer/src/model-utils.ts` — pure helper `isModelBelowQualityFloor(quality, task)` + `formatRemaining(entry)`.
- `apps/desktop/test/model-utils.test.ts` — Vitest unit tests for quality-floor warning detection and remaining-limit formatting.
- `apps/desktop/src/main/index.ts` — update smoke test to navigate `Keys & providers` / `Models` / `System test` tabs cleanly (preserving all WP-01–WP-04 smoke assertions: Ping, reload replay, DPAPI key add/leak/persist/delete, thread persist/delete, plus testing `Models` tab below-floor warning or tab switching & Up/Down/Disable key controls!).

### Tracking
- `DECISIONS.md` — add `CR-007`.
- `PROGRESS.md` — live task updates.

---

## D. TASK LIST

1. **Create branch & record `CR-007` in `DECISIONS.md`** *(small)*
   - What: Branch `wp-06-settings-keys-models`; record `vault.setEnabled`, `vault.reorder`, new `settings` keys (`models.priority`, `gateway.retries`, `gateway.firstByteTimeoutMs`, `gateway.stallTimeoutMs`, `gateway.maxTotalWaitMs`, reserved `limits.maxParallelRuns`), `System test` tab, and "no Zustand yet" in `DECISIONS.md`.
   - Verify: clean diff in `DECISIONS.md`.

2. **Add `GatewayRuntimeConfig` + `updateRuntimeConfig()` in `@athanga/gateway`** *(small)*
   - What: Allow live updates of `priorityModels`, `retries`, `firstByteTimeoutMs`, `stallTimeoutMs`, and `maxTotalWaitMs` without restarting `ModelGateway`.
   - Verify: `pnpm --filter @athanga/gateway build`.

3. **Add `vault.setEnabled`, `vault.reorder`, `gateway.getConfig`, `gateway.setConfig` in `@athanga/core` + tests** *(medium)*
   - What: Update `ProviderKeysRepo`, `VaultStore`, `VaultService`, `GatewayService`, `CoreHost` (startup load from `settings`), write `packages/core/test/gateway-settings.test.ts` proving strict validation ranges AND **live retry-count change without restart** against `@athanga/fake-provider`.
   - Verify: `pnpm --filter @athanga/core build && pnpm test packages/core/test/gateway-settings.test.ts`.

4. **Build `model-utils.ts` + `KeysPanel.tsx` + `ModelsPanel.tsx` + two-column `App.tsx`** *(large)*
   - What: Plain black-and-white two-column shell (`Keys & providers`, `Models`, `System test`), 3-step first-start guide, full keys table with Up/Down/Test/Enable/Disable/Delete, multi-key note, collapsible custom provider form, password-vault box (only for `password` backend), Models dropdown showing **all** catalog models with inline below-floor warning, retry/timeout inputs with defaults & Reset buttons.
   - Verify: `pnpm --filter @athanga/desktop typecheck && pnpm --filter @athanga/desktop build`.

5. **Add `model-utils.test.ts` & update real Electron smoke check** *(medium)*
   - What: Unit tests for below-floor warning helper and formatting; update `apps/desktop/src/main/index.ts` smoke test to work across the new tabs (verifying `Keys & providers` add/no-leak/restart/delete + `Disable/Enable` toggle, `Models` tab renders all models, and `System test` tab runs Ping/reload/Threads checks).
   - Verify: `pnpm typecheck`, `pnpm lint`, `pnpm build`, `pnpm test`, `pnpm --filter @athanga/desktop smoke`.

6. **Close `WP-06` (Phase 2 complete!)** *(small)*
   - What: Update `PROGRESS.md`, commit, tag `wp-06-done`, present Completion Report.

---

## E. INTERFACES

### New `vault.*` RPC methods (owner: `M4`)
- `vault.setEnabled`: `{ keyId: string, enabled: boolean }` → `{ ok: true }`
- `vault.reorder`: `{ orderedKeyIds: string[] }` → `{ ok: true }`

### New `gateway.*` RPC methods (owner: `M5`)
- `gateway.getConfig`: `{}` → `{ priorityModels, retries, firstByteTimeoutMs, stallTimeoutMs, maxTotalWaitMs, defaults }`
- `gateway.setConfig`: partial validated object → updated config (`INVALID_PARAMS` if outside range):
  - `retries`: int `0`–`10` (default `3`)
  - `firstByteTimeoutMs`: int `1000`–`120000` (default `20000`)
  - `stallTimeoutMs`: int `1000`–`120000` (default `15000`)
  - `maxTotalWaitMs`: int `5000`–`1800000` (default `300000`)
  - `priorityModels`: `Partial<Record<'plan' | 'code' | 'fast' | 'summarize', string>>`

### Settings keys in SQLite `settings` table
- `models.priority`
- `gateway.retries`
- `gateway.firstByteTimeoutMs`
- `gateway.stallTimeoutMs`
- `gateway.maxTotalWaitMs`
- `limits.maxParallelRuns` *(reserved default `2`, `F-23` — exposed in `WP-30`)*

---

## F. TESTS

- `packages/core/test/gateway-settings.test.ts`:
  - `vault.setEnabled` toggles `enabled` in SQLite and reflects immediately in `gateway.status()`.
  - `vault.reorder` updates `sort_order` cleanly in one transaction.
  - `gateway.setConfig` rejects out-of-range values (`retries: 11`, `retries: -1`, `firstByteTimeoutMs: 100`, `stallTimeoutMs: 500`, `maxTotalWaitMs: 1000`) with `INVALID_PARAMS`.
  - **Live apply without restart:** change `gateway.retries` from `3` → `1` while Core stays running, call `gateway.chat` against a `429` `@athanga/fake-provider`, and assert **exactly 2 requests** (1 initial + 1 retry) instead of 4!
  - Settings persist across simulated Core restart (`CoreHost` reload on same `dataDir`).
- `apps/desktop/test/model-utils.test.ts`:
  - `isModelBelowQualityFloor` correctly flags `basic` on `code`/`plan` and `good` on `plan`, while allowing `best` everywhere.
  - `formatRemaining` clearly shows `reported` vs `estimated` vs `unknown`.
- Real Electron 45 smoke test (`smoke.mjs`):
  - Full WP-01–WP-05 checks across the new tabs + verifies toggling key Enable/Disable, checking `Models` dropdown renders all catalog models, and zero full-key leaks in DOM/disk.

---

## G. SECURITY CHECKS

- Rule 3.2 #3/#4: Password input clears immediately on submit (`finally`); saved keys show only `..last4`; `providers.test` errors are redacted; no screen ever reads a key back.
- Rule 3.2 #11: Provider names, privacy notes, and error strings render as plain React text (never `dangerouslySetInnerHTML`); terms links open strictly via validated `https://` `openExternal`.
- Rule 3.3: Plain black-and-white CSS, standard HTML inputs/tables/buttons, system fonts, status written in words.

---

## H. DEFINITION OF DONE

- [ ] New user goes from install to first key test and priority model choice via the 3-step guide without editing any file.
- [ ] Keys can be added, tested, reordered (Up/Down), disabled/enabled, and deleted (with confirm) without restart.
- [ ] Custom HTTPS providers can be added and removed from the screen.
- [ ] Models dropdown lists **all** catalog models and warns inline (without hiding) when below a task's quality floor.
- [ ] Retry/timeout validation ranges enforced in Core and verified live without restart.
- [ ] `CR-007` recorded in `DECISIONS.md`.
- [ ] No full saved key appears anywhere in DOM, `vault.json`, `athanga.db`, or logs.
- [ ] `pnpm typecheck`, `pnpm lint`, `pnpm build`, `pnpm test`, and `pnpm --filter @athanga/desktop smoke` all pass.
- [ ] Universal DoD (§2.9) checked, `PROGRESS.md` updated, Completion Report shown, tagged `wp-06-done`.

---

## I. HOW YOU CAN TRY IT

In PowerShell from `c:\Athanga`:

```powershell
pnpm --filter @athanga/desktop dev
```

1. With no keys saved, you see the **3-step first-start guide**.
2. On **Keys & providers**, add a real key (e.g., Groq/Gemini/OpenRouter), click **Test**, add a second key, try **Up/Down**, **Disable/Enable**, and **Delete**.
3. On **Models**, pick a priority model (try choosing a `basic` model for `plan` to see the inline warning) and adjust/reset retries or timeouts.
4. Switch to **System test** anytime for Ping, Countdown, Threads, and Pick folder.

---

## J. RISKS AND OPEN POINTS

1. **Test button for custom/unlisted models:** If a provider has no entry in `catalog.json`, the Test button accepts an optional model ID input beside it and explains clearly if left empty.
2. **Smoke test selectors:** Because `Ping`, `Countdown`, and `Threads` move into the `System test` tab, `smoke.mjs` checks will click the tab buttons first before interacting with each panel.
3. **One small note on `vault.reorder`:** Wrapped in a SQLite transaction so a partial failure can never corrupt `sort_order`.

---

## K. REQUEST (Gate 2)

Do you approve this plan (`DOCS/plans/WP-06-settings-keys-models.md`), or what would you like changed?
