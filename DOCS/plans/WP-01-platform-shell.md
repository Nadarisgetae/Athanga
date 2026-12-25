# IMPLEMENTATION PLAN: WP-01 · M1 Platform shell

Status: **WAITING GATE 2** (do not build until approved)
Date: 2026-12-26
Branch (once approved): `wp-01-platform-shell`

---

## A. GOAL AND SCOPE

**Included:**
- Scaffold `apps/desktop` (`main`, `preload`, `renderer`) using `electron-vite`, React, TypeScript strict, and `@athanga/shared`.
- Implement the Electron **Main process** security baseline:
  - Single-instance lock (second launch focuses first window).
  - Window size/position persistence (plain JSON in `app.getPath('userData')`, sanitized against off-screen bounds).
  - Native title bar; closing the window quits the app and stops Core on all systems.
  - Custom `app://` protocol registered before `ready` (no `file://`).
  - Strict CSP (production: no remote scripts, no `eval`, `connect-src 'self'`; dev-only relaxation for Vite HMR).
  - `contextIsolation: true`, `sandbox: true`, `nodeIntegration: false`, `webSecurity: true`.
  - Block in-app navigation and new windows; allow validated `https://` links only via `shell.openExternal`.
  - Deny all web permission requests (`setPermissionRequestHandler`).
  - Electron fuses configured via `@electron/fuses` hook for release builds (`RunAsNode: false`, `EnableNodeCliInspectArguments: false`, `EnableEmbeddedAsarIntegrityValidation: true`, `OnlyLoadAppFromAsar: true`).
- Implement minimal typed **Preload bridge** (`window.athangaShell`):
  - `platform`
  - `connectCore()` (delivers one `MessagePort` to the page via `window.postMessage`)
  - `pickFolder()` (runs native OS folder dialog in Main, sends `folderGrant` to Core over control channel)
  - `openExternal(url)` (validated `https://` only)
  - **No custom window buttons (native title bar) and no `onDeepLink` (`F-12`).**
- Implement **Core supervisor** in Main:
  - Spawns Core as an Electron `utilityProcess` with a `MessageChannelMain` (one port to Core, one port to preload).
  - Sends `paths` (`dataDir`, `logsDir`) and `folderGrant` over the private control channel; waits for `ready` with timeout.
  - Restarts on crash with shared `backoffDelayMs()` — **max 3 restarts in a 60-second window**, then enters `failed` state and exposes the log path.
  - Quit flow sends `shutdown`, waits up to a timeout, then force-kills Core.
- Add a **throwaway Core stub** (`apps/desktop/src/main/core-stub.ts` compiled as a utility entry) that validates `paths`, replies `ready`, accepts `folderGrant`, holds its `MessagePort`, and exits cleanly on `shutdown`. (Replaced by real Core in `WP-02`.)
- Build a **plain black-and-white React screen** showing `Athanga`, current Core status (`starting` / `ready` / `restarting` / `failed`), crash error + log path when `failed`, and a simple `Pick folder` test button.
- Configure `electron-builder` (unsigned Windows NSIS target + macOS/Linux config stubs).
- Add Vitest unit tests + a real Electron headless/window smoke & security check.

**Explicitly NOT included:**
- No RPC router, `system.ping`, event bus, or logging service (`WP-02`).
- No SQLite / Drizzle database (`WP-03`).
- No `safeStorage` encrypt/decrypt handlers (`WP-04`).
- No custom title bar, tray mode, themes, animations, or icons polish (plain v1 UI rule §3.3).
- No code signing or auto-updater (`WP-33`).
- No `onDeepLink` (`F-12`).
- No Playwright yet (`WP-34`).

---

## B. DECISIONS MADE

### User decisions / assumptions
- Closing the window quits the app and stops Core (confirmed §1.3 / Gate 1).
- Native Windows title bar (confirmed §1.3 / Gate 1).
- Pin **`electron@45.7.0`** (stable since 2026-10-20; bundles Node `24.22.0`, Chromium 156, V8 15.6).
- *Assumption noted:* Testing on Windows 10/11 x64 (exact OS build can be noted during manual verification).

### Pinned dependencies (all verified on `registry.npmjs.org`, published ≤ `2026-12-12`, MIT license)
| Package | Exact version | Release date | Purpose |
|---|---|---|---|
| `electron` | `45.7.0` | 2026-12-09 | Desktop shell runtime |
| `electron-vite` | `6.0.0` | 2026-10-14 | Multi-entry main/preload/renderer dev & build |
| `vite` | `8.4.2` | 2026-12-08 | Bundler for `electron-vite` |
| `@vitejs/plugin-react` | `6.3.1` | 2026-12-02 | React Fast Refresh / JSX transform |
| `react` | `19.2.9` | 2026-10-14 | UI library |
| `react-dom` | `19.2.9` | 2026-10-14 | DOM renderer |
| `@types/react` | `19.3.3` | 2026-11-25 | React types |
| `@types/react-dom` | `19.3.0` | 2026-09-09 | React DOM types |
| `electron-builder` | `26.18.1` | 2026-10-26 | Unsigned NSIS / DMG / AppImage+deb packaging config |
| `@electron/fuses` | `2.1.3` | 2026-06-29 | Release-build Electron security fuses |

*Live `pnpm audit` runs right after install in Task 1.*

### Key design choices
- **Pure security & supervisor helpers separated from Electron APIs** (`security.ts`, `window-state.ts`, `core-supervisor.ts`): lets Vitest test every rule cleanly in plain Node without mocking Electron globally.
- **No Playwright dependency yet:** real Electron security + crash-restart verification uses a small built-in smoke test script launched directly with the local `electron` binary (`pnpm --filter @athanga/desktop smoke`). Simpler and avoids pulling Chromium twice (ANDREJ #2).
- **`app://` protocol serving static renderer files:** maps `app://athanga/*` strictly inside `out/renderer` with normalized path containment check (no traversal out of `out/renderer`).
- **Control channel uses `utilityProcess` `postMessage`**, strictly validated with `controlMessageSchema` from `@athanga/shared`; renderer port is a separate `MessageChannelMain` pair.

---

## C. FILES

### Updated root files
- `package.json` — add convenience note/script if needed (no extra deps; workspace already includes `apps/*`).
- `vitest.config.ts` — include `apps/*/test/**/*.test.ts`.
- `eslint.config.mjs` — ignore `**/out/**` and `**/release/**` if not already covered.
- `PROGRESS.md`, `DECISIONS.md` — record WP-01 tech checks and progress.

### New `apps/desktop` package
- `apps/desktop/package.json` — `@athanga/desktop` (private), scripts: `dev`, `build`, `typecheck`, `package:win` (`electron-builder --win --dir` / unsigned NSIS), `smoke`.
- `apps/desktop/tsconfig.json` — base TS config referencing node + web configs.
- `apps/desktop/tsconfig.node.json` — Main, preload, Core stub, electron-vite config (`module: NodeNext`).
- `apps/desktop/tsconfig.web.json` — Renderer (`jsx: react-jsx`, `lib: ["ES2023", "DOM", "DOM.Iterable"]`).
- `apps/desktop/electron.vite.config.ts` — main (including `core-stub` utility entry), preload, renderer entries.
- `apps/desktop/electron-builder.yml` — productName `Athanga`, appId `com.athanga.desktop`, NSIS (Windows x64), DMG (macOS), AppImage + deb (Linux), unsigned, `afterPack` fuse script.
- `apps/desktop/scripts/after-pack.mjs` — applies `@electron/fuses` to packaged Electron binary.
- `apps/desktop/scripts/smoke.mjs` — launches built Electron app in smoke mode, asserts real renderer isolation, CSP, blocked navigation/new windows, Core `ready`, Core crash → auto-restart → `ready`, and clean exit.
- `apps/desktop/src/shared/shell-types.ts` — `AthangaShell` interface, `CoreStatus` type, IPC channel constants.
- `apps/desktop/src/main/security.ts` — pure helpers: `buildCspHeader(isDev)`, `validateExternalHttpsUrl(raw)`, `resolveAppAssetPath(rootDir, requestUrl)`, `isAllowedNavigation(url, isDev)`.
- `apps/desktop/src/main/window-state.ts` — pure helpers: `parseWindowBounds`, `clampWindowBounds` + tiny JSON load/save helper.
- `apps/desktop/src/main/core-supervisor.ts` — pure state machine & restart controller (`starting`, `ready`, `restarting`, `failed`, max 3 crashes per 60s window using `backoffDelayMs`, graceful `shutdown` with timeout + force kill).
- `apps/desktop/src/main/core-stub.ts` — throwaway `utilityProcess` entry validating `paths`, replying `ready`, accepting `folderGrant`, holding the renderer `MessagePort`, and exiting on `shutdown`.
- `apps/desktop/src/main/index.ts` — Electron entry: single-instance lock, `registerSchemesAsPrivileged` (`app://`), protocol handler, CSP header hook, permission deny, navigation/window-open blocker, validated IPC handlers (`pickFolder`, `openExternal`, `connectCore`, `getCoreStatus`), Core supervisor wiring, smoke-test hook, quit flow.
- `apps/desktop/src/preload/index.ts` — minimal `contextBridge.exposeInMainWorld('athangaShell', ...)` forwarding `MessagePort` via `window.postMessage`.
- `apps/desktop/src/renderer/index.html` — minimal HTML shell.
- `apps/desktop/src/renderer/src/main.tsx` — React root.
- `apps/desktop/src/renderer/src/env.d.ts` — `Window.athangaShell` typing.
- `apps/desktop/src/renderer/src/App.tsx` — plain black-and-white screen showing `Athanga`, `Core: <status>`, error + log path when `failed`, and `Pick folder` test control.
- `apps/desktop/src/renderer/src/styles.css` — minimal black-on-white system-font CSS (no gradients, shadows, animations).
- `apps/desktop/test/security.test.ts` — Vitest unit tests for CSP, `https` URL validation, `app://` path-traversal rejection, navigation blocking, window bounds clamping.
- `apps/desktop/test/core-supervisor.test.ts` — Vitest unit tests for startup `ready`, `folderGrant`, crash → restart → `ready`, 3-crashes-in-60s → `failed`, `ready` timeout, and graceful/forced `shutdown`.

---

## D. TASK LIST

1. **Scaffold `apps/desktop`, install pinned dependencies & run `pnpm audit`** *(medium)*
   - What: Create branch `wp-01-platform-shell`, `apps/desktop` manifests/TS/Vite configs, install exact deps, verify `pnpm audit`, record tech checks in `DECISIONS.md`.
   - Verify: `pnpm install` exits 0; `pnpm audit` reports no critical/high vulnerabilities.

2. **Pure security & window-state helpers + unit tests** *(small)*
   - What: Implement `security.ts` and `window-state.ts` + `test/security.test.ts`.
   - Verify: `pnpm test apps/desktop/test/security.test.ts` passes (including traversal attempts like `app://athanga/../../secret`, `http://`, `file://`, `javascript:` URLs).

3. **Core supervisor state machine + unit tests** *(medium)*
   - What: Implement `core-supervisor.ts` using `@athanga/shared`'s `controlMessageSchema` and `backoffDelayMs`, plus `test/core-supervisor.test.ts`.
   - Verify: `pnpm test apps/desktop/test/core-supervisor.test.ts` passes (3 crashes/60s → `failed`, >60s window resets counter, shutdown timeout triggers force kill, `folderGrant` forwarded).

4. **Throwaway Core stub + Main process + Preload bridge** *(large)*
   - What: Implement `src/shared/shell-types.ts`, `core-stub.ts`, `src/main/index.ts`, `src/preload/index.ts`. Wire `app://`, CSP, permission deny, IPC Zod validation + sender validation, `MessageChannelMain`, `pickFolder` → `folderGrant`, quit flow.
   - Verify: `pnpm --filter @athanga/desktop typecheck` and `pnpm --filter @athanga/desktop build` exit 0.

5. **Plain black-and-white React renderer** *(small)*
   - What: Implement `index.html`, `main.tsx`, `env.d.ts`, `App.tsx`, `styles.css`.
   - Verify: build succeeds; UI displays `Athanga` and live Core status using plain black-on-white system controls.

6. **Packaging config (`electron-builder` + `@electron/fuses`)** *(small)*
   - What: Add `electron-builder.yml` (unsigned Windows NSIS + macOS/Linux config stubs) and `scripts/after-pack.mjs` fuse script. Update `.github/workflows/ci.yml` to run `apps/desktop` typecheck/lint/test/build (packaging test optional or unsigned Windows build check).
   - Verify: `pnpm --filter @athanga/desktop build` and `--dir` unpack smoke check confirm fuses apply cleanly on Windows.

7. **Real Electron smoke & security test + full verification** *(medium)*
   - What: Write `scripts/smoke.mjs` verifying real Electron window: no `require`, no `process`, minimal `athangaShell` API keys, CSP header present, navigation & `window.open` blocked, Core stub reaches `ready`, killing Core stub triggers restart back to `ready`, and closing window exits cleanly with 0 lingering processes. Run `format:check`, `typecheck`, `lint`, `build`, `test`, and `smoke`.
   - Verify: all checks pass; Completion Report presented; tag `wp-01-done`.

---

## E. INTERFACES

### Preload bridge (`window.athangaShell`)
```ts
export type CoreStatus =
  | { state: 'starting' }
  | { state: 'ready' }
  | { state: 'restarting'; attempt: number; maxAttempts: number }
  | { state: 'failed'; reason: string; logPath: string };

export interface AthangaShell {
  readonly platform: 'win32' | 'darwin' | 'linux';
  connectCore(): Promise<void>; // triggers MessagePort delivery via window.postMessage({ type: 'athanga:core-port' })
  getCoreStatus(): Promise<CoreStatus>;
  onCoreStatus(cb: (status: CoreStatus) => void): () => void;
  pickFolder(): Promise<string | null>;
  openExternal(url: string): Promise<void>;
}
```
- **IPC sender validation:** every handler verifies `event.senderFrame` belongs to the trusted `app://athanga` origin (or Vite dev server origin in dev mode).
- **IPC payload validation:** `openExternal` validates `z.url({ protocol: /^https$/ })` via Zod.
- **Control channel:** uses existing `controlMessageSchema` (`paths`, `ready`, `folderGrant`, `shutdown`) from `@athanga/shared` — no changes to Master Plan Part 5.

---

## F. TESTS

- **Vitest unit tests (`apps/desktop/test/`):**
  - `security.test.ts`: CSP header contents (prod vs dev), `https://` allow / `http://` & `file://` & `javascript:` reject, `app://` path traversal rejection (`..`, absolute, encoded `%2e%2e`), navigation allow/deny, window bounds clamping.
  - `core-supervisor.test.ts`: startup → `ready`, `ready` timeout → restart, 3 crashes inside 60s → `failed`, crash after 60s resets counter, `folderGrant` sent only when running, `shutdown` clean exit vs force kill after timeout.
- **Real Electron smoke test (`scripts/smoke.mjs`):**
  - Runs against built `apps/desktop/out/` in real Electron.
  - Confirms `typeof window.require === 'undefined'`, `typeof window.process === 'undefined'`.
  - Confirms `Object.keys(window.athangaShell)` contains only the 5 allowed members (no `ipcRenderer`, no `onDeepLink`, no window controls).
  - Confirms `Content-Security-Policy` header is applied to `app://athanga/index.html`.
  - Confirms `window.open('https://example.com')` does not open a new window and programmatic navigation to `https://example.com` is blocked.
  - Confirms Core stub reaches `ready`, receives a `MessagePort`, survives a simulated kill by auto-restarting back to `ready`, and exits cleanly.

---

## G. SECURITY CHECKS

- Rule 3.2 #1: `contextIsolation: true`, `sandbox: true`, `nodeIntegration: false`, custom `app://`, strict CSP, navigation/new-window blocked, permissions denied, `@electron/fuses` applied on packaged builds.
- Rule 3.2 #2: minimal typed preload bridge; raw `ipcRenderer` never exposed; sender origin + Zod validation on IPC handlers.
- Rule 3.2 #9: `pickFolder()` runs exclusively in Main and issues a `folderGrant` to Core over the private control channel.
- Rule 3.3: plain black-and-white UI, system fonts, no animations/shadows/gradients.
- Rule 2.8: exact pinned versions ≤ `2026-12-12`, MIT licenses, `pnpm audit` verified.

---

## H. DEFINITION OF DONE

- [ ] The app starts and shows a plain `Athanga` window on Windows.
- [ ] Killing the Core stub triggers automatic restart and the UI updates `starting/restarting → ready`.
- [ ] After 3 crashes within a minute, the plain error screen shows with the log path.
- [ ] Security unit tests and real Electron smoke checks pass (`require`/`process` absent, navigation & new windows blocked, CSP active).
- [ ] Release packaging config (`electron-builder.yml`) applies Electron fuses cleanly on Windows (`--dir` check).
- [ ] Closing the window ends all Athanga processes.
- [ ] `pnpm typecheck`, `pnpm lint`, `pnpm format:check`, `pnpm test`, `pnpm build`, and `pnpm --filter @athanga/desktop smoke` all pass.
- [ ] Universal DoD (§2.9) checked, `PROGRESS.md` & `DECISIONS.md` updated, Completion Report shown, repo tagged `wp-01-done`.

---

## I. HOW YOU CAN TRY IT

After Gate 2 and build complete, run in PowerShell from `c:\Athanga`:

```powershell
pnpm install
pnpm --filter @athanga/desktop dev
```

Expected:
1. A plain black-and-white Windows window titled **Athanga** opens with the native title bar and displays `Core: ready`.
2. Click **Pick folder**, select any folder — it shows the selected path and sends a `folderGrant` to the Core stub.
3. Close the window — check Task Manager to confirm no `Athanga` / `electron` child processes remain.
4. Run `pnpm --filter @athanga/desktop smoke` to see the automated Electron security & crash-restart check pass.

---

## J. RISKS AND OPEN POINTS

1. **Windows Electron binary download during `pnpm install`:** `electron@45.7.0` downloads its ~100MB binary once during install. Needs network (`BypassSandbox: true`).
2. **Real Electron smoke test in sandbox:** Electron GUI/GPU processes sometimes behave differently inside a restricted sandbox; if so, we'll run only the Electron smoke command outside the sandbox and note it transparently.
3. **Packaged fuse verification (`electron-builder --dir`):** Packaging uses `winCodeSign` archives on Windows; if unsigned `--dir` hits symlink issues in Windows Developer Mode, we'll flag it immediately via the Issue protocol.
4. **CI note:** Adding `apps/desktop` builds to `.github/workflows/ci.yml` keeps Windows CI checking everything automatically on push.

---

## K. REQUEST (Gate 2)

Do you approve this plan (`DOCS/plans/WP-01-platform-shell.md`), or what would you like changed?
