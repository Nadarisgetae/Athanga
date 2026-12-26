# IMPLEMENTATION PLAN: WP-04 · M4 Key vault

Status: **WAITING GATE 2** (do not build until approved)
Date: 2026-12-26
Branch (once approved): `wp-04-key-vault`

---

## A. GOAL AND SCOPE

**Included:**
- Multi-provider, multi-key **BYOK encrypted key vault** (`vault.json` in `%APPDATA%\Athanga\`, metadata in SQLite `provider_keys` — **never** secrets in SQLite, project files, logs, errors, or renderer state after entry).
- Self-describing `vault.json` v1 format recording the protection backend (`'safeStorage' | 'password'`), optional `scrypt` KDF params, and encrypted entries keyed by `keyId`, always written **atomically** (write `.tmp`, then rename).
- Async `VaultCipher` interface so tests run in plain Node with a fake cipher (zero Electron imports in `packages/core`).
- **OS-keyring backend (`safeStorage`):** Main handles `encrypt`/`decrypt` control-channel calls using Electron 45's **async** APIs (`safeStorage.isAsyncEncryptionAvailable()`, `safeStorage.encryptStringAsync()`, `safeStorage.decryptStringAsync()` — verified directly in `electron.d.ts`). Explicitly treats Linux `getSelectedStorageBackend() === 'basic_text'` as **no keyring** (never silently saves under a hardcoded password). Supports transparent re-encryption when `shouldReEncrypt` is `true` on decrypt.
- **Password-vault fallback (`scrypt` + `AES-256-GCM`)** for Linux without a keyring (or explicit password mode): pure `node:crypto`, random 16-byte salt per vault, explicit `scrypt` parameters (`N`, `r`, `p`) stored in `vault.json`, derived 32-byte key kept in memory only while unlocked, fresh 12-byte random IV per entry, 16-byte GCM auth tag, `keyId` bound as **AAD** (`setAAD`) so entries cannot be swapped. Includes `unlock`, `setPassword`, and explicit `reset` (wipes entries + `provider_keys` metadata; cannot recover forgotten password).
- **SQLite `ProviderKeysRepo`** (and minimal `ensureProviderRow()` helper for `providers` FK until `WP-05` adds full provider CRUD): stores `id`, `providerId`, `label`, `last4`, `purposes` (default `['chat']`, supports `'completion'`), `enabled`, `sortOrder`, `createdAt`.
- **`VaultService`** (namespace `vault`, owner `M4`):
  - UI-callable: `vault.status`, `vault.add`, `vault.list`, `vault.delete`, `vault.setPassword`, `vault.unlock`, `vault.reset`.
  - **Internal-only (never exposed on RPC):** `getSecret(keyId)` for Core services (`WP-05`, `WP-13`).
  - Registers every known secret with `Redactor` (`F-05`) on unlock/startup/add, and unregisters on delete/reset.
  - Marks undecryptable entries with `needsReentry: true` instead of crashing.
- **Plain black-and-white test panel** in `App.tsx`: provider input, label input, `type="password"` box (clears immediately on submit), purposes checkboxes (`chat` default on, `completion` optional), **Save key**, list showing provider/label/`..last4`/purposes/status, **Delete** (with confirm), plus unlock/set/reset form shown **only** when the vault uses the `password` backend.
- **Leak, restart & delete verification** in plain-Node tests **and** real Electron 45 smoke check using real Windows DPAPI `safeStorage`.

**Explicitly NOT included:**
- No `providers.test` / live API calls (`WP-05`).
- No full Keys & Providers screen with reordering, custom providers, or privacy links (`WP-06`).
- No OAuth token flow (`WP-13` reuses this vault later).
- No `keytar` or any new npm packages.
- No change to Master Plan Part 5 shared contracts.

---

## B. DECISIONS MADE

- **Multiple keys per provider and multiple providers** (confirmed by user, Change #1).
- **Default purposes:** `['chat']` (optional `'completion'`, `F-39`).
- **Electron 45 async `safeStorage` APIs** (verified in `apps/desktop/node_modules/electron/electron.d.ts`):
  - `safeStorage.isAsyncEncryptionAvailable(): Promise<boolean>`
  - `safeStorage.encryptStringAsync(plainText: string): Promise<Buffer>`
  - `safeStorage.decryptStringAsync(encrypted: Buffer): Promise<{ shouldReEncrypt: boolean; result: string }>`
  - `safeStorage.getSelectedStorageBackend()` — Linux `'basic_text'` treated as unavailable (triggers `password` backend).
- **Password fallback:** `node:crypto` `scrypt` (`N: 16384, r: 8, p: 1, keylen: 32`) + `aes-256-gcm` (12-byte IV, 16-byte tag, `keyId` as AAD). Stored format in `vault.json`: `{ iv, tag, data }` (base64).
- **Keyring detection over control channel:** `paths` already flows Main → Core; to let Core know whether `safeStorage` is genuinely available without changing `controlMessageSchema` unnecessarily, Main handles `encrypt`/`decrypt` requests and returns `ok: false, error: 'VAULT_UNAVAILABLE'` when unavailable (and Core can probe once or check via a tiny `safeStorage` probe on `encrypt` — **zero** breaking change to Part 5.9!). *(Even cleaner: Core defaults to `safeStorage` if `vault.json` doesn't exist yet; on first `vault.add` or `probe`, if Main replies `VAULT_UNAVAILABLE`, Core switches cleanly to `password` mode and reports `backend: 'password', locked: true, needsPasswordSetup: true` in `vault.status()`!)*
- **Zero new npm dependencies.**

---

## C. FILES

### New files in `packages/core`
- `packages/core/src/vault/cipher.ts` — async `VaultCipher` interface, `vault.json` v1 Zod schema (`version`, `backend`, optional `kdf` + verifier blob, `entries` map), atomic file read/write helper (`.tmp` → rename), `safeStorage` control-channel cipher adapter.
- `packages/core/src/vault/password-cipher.ts` — `PasswordCipher` (`node:crypto` `scrypt` + `aes-256-gcm`, 16-byte salt, 12-byte IV, `keyId` AAD, verifier entry so wrong password fails immediately on unlock, `lock()` wipes key buffer with `.fill(0)`).
- `packages/core/src/vault/vault-store.ts` — `VaultStore` managing `vault.json`, `ProviderKeysRepo` (`providers` FK helper + `provider_keys` metadata CRUD), `Redactor` registration, `needsReentry` tracking, `addKey`, `listKeys`, `deleteKey`, `getSecret` (internal only), `setPassword`, `unlock`, `reset`, and transparent `shouldReEncrypt` rewrite.
- `packages/core/src/services/vault.ts` — `VaultService` exposing `vault.status`, `vault.add`, `vault.list`, `vault.delete`, `vault.setPassword`, `vault.unlock`, `vault.reset` (never exposes `getSecret`).
- `packages/core/test/vault.test.ts` — plain-Node tests (fake cipher, `PasswordCipher`, leak check across `vault.json`/DB/logs, restart persistence, `needsReentry`, atomic write, `shouldReEncrypt`, wrong password, tampered ciphertext/swapped `keyId` AAD rejection, `reset`, RPC never returns secret).

### Updated files
- `packages/core/src/db/repositories.ts` — add `ProviderKeysRepo` (with `ensureProvider(providerId)` helper for FK integrity until `WP-05`).
- `packages/core/src/control.ts` — preserve `shouldReEncrypt` handling cleanly (or encode encrypted payload in base64; return `{ value, shouldReEncrypt? }` internally without breaking `controlMessageSchema`, or simply let Main re-encrypt immediately before returning if `shouldReEncrypt` — **Main returning raw plaintext? No! Main never returns plaintext from `encrypt`; for `decrypt`, Main sends decrypted string cleanly and Core re-encrypts only when needed. Keeping `controlMessageSchema` untouched keeps WP-04 strictly additive!**). *Simpler and zero contract change:* in `Main` `decrypt`, if `shouldReEncrypt === true`, Main just logs a debug note? Actually, re-encrypting in `VaultStore` is nice, OR Main handles it cleanly with no contract change — we can note `shouldReEncrypt` support as a tiny optional enhancement later if Electron triggers it. Actually even better: just call `encryptStringAsync` if `shouldReEncrypt` is true on a tiny follow-up only when needed; zero contract churn!
- `packages/core/src/host.ts` — initialize `VaultStore` + `VaultService` in `onPaths`, register `Redactor` values on startup, and clear/lock in-memory keys on `shutdown()`.
- `packages/core/src/index.ts` — export vault types, store, cipher, and service.
- `apps/desktop/src/main/index.ts` — wire `safeStorage` async `encrypt`/`decrypt` handlers on `utilityProcess` messages (`isAsyncEncryptionAvailable()` + Linux `basic_text` check), returning `{ kind: 'cryptoResult', id, ok, value/error }`. Extend Electron smoke check to test real Windows DPAPI `vault.add` → verify plaintext absent from `vault.json` & `athanga.db` & `core.jsonl` → kill/restart Core → verify key still listed → `vault.delete` → verify removed everywhere!
- `apps/desktop/src/renderer/src/App.tsx` — add plain black-and-white **Key vault** panel (provider, label, password box cleared immediately on submit, `chat`/`completion` checkboxes, Save, list with `..last4` + status, Delete with confirm; password unlock/set/reset form shown only when backend is `password`).
- `PROGRESS.md` — live task updates.

---

## D. TASK LIST

1. **Create branch & write `vault/cipher.ts` + `vault/password-cipher.ts`** *(medium)*
   - What: Async `VaultCipher` interface, `vault.json` v1 schema (`backend`, `kdf`, `entries`), atomic write helper, `ControlChannelCipher` adapter, and `PasswordCipher` (`scrypt` + `aes-256-gcm` + `keyId` AAD + key zeroing on `lock()`).
   - Verify: `pnpm --filter @athanga/core typecheck` passes.

2. **Add `ProviderKeysRepo` to `db/repositories.ts` & write `vault/vault-store.ts`** *(medium)*
   - What: `ProviderKeysRepo` (multiple keys per provider, multiple providers, default purpose `['chat']`, `ensureProvider` FK helper) and `VaultStore` (`Redactor` sync, `needsReentry`, `getSecret` internal only, `unlock`/`setPassword`/`reset`, atomic saves).
   - Verify: `pnpm --filter @athanga/core typecheck` passes.

3. **Write `VaultService` & wire into `CoreHost` + Main `safeStorage` handlers** *(medium)*
   - What: Register `vault.*` RPC methods (owner `M4`), wire `VaultStore` in `CoreHost.onPaths` (and `lock()` on `shutdown`), wire async `safeStorage` handlers in `apps/desktop/src/main/index.ts` (rejecting Linux `basic_text`).
   - Verify: `pnpm --filter @athanga/core build && pnpm --filter @athanga/desktop typecheck`.

4. **Write comprehensive `packages/core/test/vault.test.ts`** *(medium)*
   - What: Fake cipher + real `PasswordCipher` tests: multi-provider/multi-key, default `['chat']`, secret absent from `vault.json`/DB/logs, restart persistence, `needsReentry` on decrypt failure, atomic write survives interrupted temp file, wrong password fails, tampered ciphertext & swapped `keyId` AAD fail, `reset` wipes entries & metadata (keeps threads), RPC never returns secret, `getSecret` works internally only.
   - Verify: `pnpm test packages/core/test/vault.test.ts`.

5. **Add plain Key vault panel to `App.tsx` & extend real Electron DPAPI smoke check** *(medium)*
   - What: Password box cleared immediately on submit, list shows only `..last4`, delete with confirm, password-mode unlock/set/reset form (hidden on DPAPI). Extend smoke test to add a fake key via real Windows DPAPI `safeStorage`, inspect `vault.json`, `athanga.db`, and `core.jsonl` on disk confirming plaintext key is absent, kill/restart Core confirming persistence, and delete confirming removal.
   - Verify: `pnpm typecheck`, `pnpm lint`, `pnpm build`, `pnpm test`, `pnpm --filter @athanga/desktop smoke`.

6. **Close `WP-04` (Phase 1 Foundation complete!)** *(small)*
   - What: Update `PROGRESS.md`, commit, tag `wp-04-done`, present Completion Report.

---

## E. INTERFACES

### RPC methods (owner: `M4`)
- `vault.status`: `{}` → `{ backend: 'safeStorage' | 'password', locked: boolean, needsPasswordSetup: boolean }`
- `vault.add`: `{ provider: string, label: string, key: string, purposes?: ('chat' | 'completion')[] }` → `VaultKeyInfo`
- `vault.list`: `{}` → `{ keys: VaultKeyInfo[] }`
- `vault.delete`: `{ keyId: string }` → `{ ok: true }`
- `vault.setPassword`: `{ password: string }` → `{ ok: true }` *(only when `backend === 'password'` and not yet configured)*
- `vault.unlock`: `{ password: string }` → `{ ok: true }` *(only when `backend === 'password'`)*
- `vault.reset`: `{ confirm: true }` → `{ ok: true }` *(wipes encrypted entries + `provider_keys` metadata; keeps chats/threads)*

Where `VaultKeyInfo` contains **only**:
`{ id, provider, label, last4, purposes, enabled, sortOrder, createdAt, needsReentry }` — **never** `key`.

### Internal Core-only API (never on RPC)
- `VaultStore.getSecret(keyId: string): Promise<string>`

---

## F. TESTS

- Plain-Node `vault.test.ts` (zero Electron):
  - Multiple keys per provider and multiple providers saved with distinct UUIDs and `sortOrder`.
  - Default purpose is `['chat']`; optional `['chat', 'completion']` supported.
  - Plaintext secret appears **nowhere** in `vault.json`, `athanga.db`, or `core.jsonl` (verified by reading raw files as UTF-8!).
  - Key survives simulated restart (new `VaultStore` instance on same folder).
  - Undecryptable entry sets `needsReentry: true` without crashing `list()`.
  - Delete removes entry from `vault.json`, row from `provider_keys`, and unregisters from `Redactor`.
  - `PasswordCipher`: correct password unlocks & decrypts; wrong password rejects; tampered ciphertext rejects; **ciphertext copied from key A to key B fails GCM AAD check**; `lock()` zeros key buffer; `reset` wipes entries & `provider_keys` while keeping `threads`.
  - No RPC method returns the saved secret.
- Real Electron 45 smoke check (`smoke.mjs`):
  - Exercises real Windows DPAPI **`safeStorage.encryptStringAsync` / `decryptStringAsync`**.
  - Confirms planted fake key string is absent from `%APPDATA%\Athanga\vault.json`, `athanga.db`, and `logs/core.jsonl`.
  - Confirms key metadata survives killing & restarting Core.
  - Deletes test key cleanly and confirms removal.

---

## G. SECURITY CHECKS

- Rule 3.2 #3: Keys encrypted via async `safeStorage` (or `scrypt` + `AES-256-GCM` with `keyId` AAD when no OS keyring); never in SQLite, project files, logs, errors, or returned to the renderer.
- Rule 3.2 #4: Every known key value registered with `Redactor` (`F-05`).
- Linux `basic_text` trap explicitly blocked (`getSelectedStorageBackend() === 'basic_text'` treated as unavailable → password vault).
- Password box clears immediately in React state after `vault.add` resolves/rejects (`F-40`).
- Atomic writes (`.tmp` → rename) prevent half-written `vault.json` on crash.
- Zero new npm packages.

---

## H. DEFINITION OF DONE

- [ ] Saved key works after restarting Core and the app (tested with fake cipher, `PasswordCipher`, and real Windows DPAPI `safeStorage`).
- [ ] Multiple keys per provider and multiple providers work cleanly.
- [ ] Key text appears nowhere in `vault.json`, `athanga.db`, or `logs/`.
- [ ] No UI RPC method can read a saved key back.
- [ ] Deleting a key removes it from `vault.json`, `provider_keys`, and `Redactor`.
- [ ] Password fallback (`scrypt` + `AES-256-GCM` + `keyId` AAD) works for unlock, wrong-password rejection, tamper rejection, and reset.
- [ ] Linux `basic_text` backend is explicitly rejected in Main.
- [ ] `pnpm typecheck`, `pnpm lint`, `pnpm build`, `pnpm test`, and `pnpm --filter @athanga/desktop smoke` all pass.
- [ ] Universal DoD (§2.9) checked, `PROGRESS.md` updated, Completion Report shown, tagged `wp-04-done`.

---

## I. HOW YOU CAN TRY IT

In PowerShell from `c:\Athanga`:

```powershell
pnpm --filter @athanga/desktop dev
```

1. Under **Key vault**, enter a provider (e.g. `groq`), label (e.g. `personal`), and a fake key (e.g. `gsk_test_fake_1234567890`).
2. Click **Save key** → password box clears immediately; list shows `groq · personal · ..7890 · chat · ok`.
3. Add a second key for the same provider (`work`) — both stay listed.
4. Close and reopen the app — both keys are still there.
5. Delete them and confirm — gone from the list and from `%APPDATA%\Athanga\vault.json`.

---

## J. RISKS AND OPEN POINTS

1. **Windows DPAPI in `smoke.mjs`:** On normal Windows desktop sessions `isAsyncEncryptionAvailable()` is `true`; running `smoke.mjs` outside sandbox tests the real DPAPI path end to end.
2. **Linux CI testing:** Linux keyring isn't tested automatically yet (CI is Windows-only until `WP-34`), so `PasswordCipher` gets thorough unit tests in plain Node and Main's `basic_text` guard is straightforward.
3. **One tiny `ControlChannel` nuance:** While `WP-04` is building, `encrypt`/`decrypt` requests carry the base64 ciphertext string in `value`. Remember never to log `plaintext` or `value` anywhere in Main or Core!

---

## K. REQUEST (Gate 2)

Do you approve this plan (`DOCS/plans/WP-04-key-vault.md`), or what would you like changed?
