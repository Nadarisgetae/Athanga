import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  app,
  BrowserWindow,
  dialog,
  ipcMain,
  MessageChannelMain,
  net,
  protocol,
  safeStorage,
  screen,
  session,
  shell,
  utilityProcess,
  type UtilityProcess,
} from 'electron';
import { controlMessageSchema } from '@athanga/shared';
import { z } from 'zod';
import { SHELL_IPC_CHANNELS, type CoreStatus } from '../shared/shell-types.js';
import { CoreSupervisor, type CoreProcessHandle } from './core-supervisor.js';
import {
  APP_ORIGIN,
  APP_SCHEME,
  buildCspHeader,
  isAllowedNavigation,
  isTrustedSenderUrl,
  resolveAppAssetPath,
  validateExternalHttpsUrl,
} from './security.js';
import { loadWindowBounds, saveWindowBounds } from './window-state.js';

const openExternalParamsSchema = z.string().min(1);

protocol.registerSchemesAsPrivileged([
  {
    scheme: APP_SCHEME,
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
    },
  },
]);

const devServerUrl = process.env['ELECTRON_RENDERER_URL'];
const isDev = Boolean(devServerUrl);
const devOrigin = devServerUrl ? new URL(devServerUrl).origin : undefined;
const isSmokeMode = process.env['ATHANGA_SMOKE'] === '1';

let mainWindow: BrowserWindow | null = null;
let supervisor: CoreSupervisor | null = null;
let activeUtility: UtilityProcess | null = null;
let isQuitting = false;
let shutdownCompleted = false;

function broadcastCoreStatus(status: CoreStatus): void {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send(SHELL_IPC_CHANNELS.coreStatusChanged, status);
  }
}

function getWindowStatePath(): string {
  return join(app.getPath('userData'), 'window-state.json');
}

function assertTrustedSender(senderUrl: string): void {
  if (!isTrustedSenderUrl(senderUrl, devOrigin)) {
    throw new Error('Blocked IPC request from untrusted origin');
  }
}

function registerProtocolAndSecurity(): void {
  const rendererRoot = join(import.meta.dirname, '../renderer');
  const cspHeader = buildCspHeader(isDev, devOrigin);

  protocol.handle(APP_SCHEME, async (request) => {
    const filePath = resolveAppAssetPath(rendererRoot, request.url);
    if (!filePath) {
      return new Response('Forbidden', { status: 403 });
    }
    const response = await net.fetch(pathToFileURL(filePath).toString());
    const headers = new Headers(response.headers);
    headers.set('Content-Security-Policy', cspHeader);
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers,
    });
  });

  session.defaultSession.setPermissionRequestHandler((_wc, _permission, callback) => {
    callback(false);
  });
  session.defaultSession.setPermissionCheckHandler(() => false);

  session.defaultSession.webRequest.onHeadersReceived((details, callback) => {
    const headers = { ...details.responseHeaders };
    headers['Content-Security-Policy'] = [cspHeader];
    callback({ responseHeaders: headers });
  });
}

function registerIpcHandlers(): void {
  ipcMain.handle(SHELL_IPC_CHANNELS.getCoreStatus, (event) => {
    assertTrustedSender(event.senderFrame?.url ?? '');
    return supervisor?.getStatus() ?? { state: 'starting' };
  });

  ipcMain.handle(SHELL_IPC_CHANNELS.connectCore, (event) => {
    assertTrustedSender(event.senderFrame?.url ?? '');
    if (!activeUtility) {
      throw new Error('Core process is not running');
    }
    const { port1, port2 } = new MessageChannelMain();
    activeUtility.postMessage({ kind: 'port' }, [port1]);
    event.sender.postMessage(SHELL_IPC_CHANNELS.corePortEvent, null, [port2]);
  });

  ipcMain.handle(SHELL_IPC_CHANNELS.pickFolder, async (event) => {
    assertTrustedSender(event.senderFrame?.url ?? '');
    const options: Electron.OpenDialogOptions = { properties: ['openDirectory'] };
    const result = mainWindow
      ? await dialog.showOpenDialog(mainWindow, options)
      : await dialog.showOpenDialog(options);
    if (result.canceled || result.filePaths.length === 0) {
      return null;
    }
    const folder = result.filePaths[0];
    if (!folder) {
      return null;
    }
    // Main issues the folderGrant over the private control channel (F-02).
    supervisor?.sendFolderGrant(folder);
    return folder;
  });

  ipcMain.handle(SHELL_IPC_CHANNELS.openExternal, async (event, rawUrl: unknown) => {
    assertTrustedSender(event.senderFrame?.url ?? '');
    const parsed = openExternalParamsSchema.safeParse(rawUrl);
    if (!parsed.success) {
      throw new Error('Invalid external URL payload');
    }
    const safeUrl = validateExternalHttpsUrl(parsed.data);
    if (!safeUrl) {
      throw new Error('Only https:// URLs may be opened externally');
    }
    await shell.openExternal(safeUrl);
  });
}

function createCoreSupervisor(): CoreSupervisor {
  const dataDir = app.getPath('userData');
  const logsDir = join(dataDir, 'logs');
  mkdirSync(logsDir, { recursive: true });

  const coreEntry = join(import.meta.dirname, 'core-entry.js');

  return new CoreSupervisor({
    dataDir,
    logsDir,
    baseBackoffMs: isSmokeMode ? 100 : 500,
    onStatus: broadcastCoreStatus,
    spawnCore: (): CoreProcessHandle => {
      const child = utilityProcess.fork(coreEntry, [], {
        serviceName: 'Athanga Core',
      });
      activeUtility = child;
      child.on('message', (raw) => {
        const parsed = controlMessageSchema.safeParse(raw);
        if (!parsed.success) {
          return;
        }
        if (parsed.data.kind === 'openExternal') {
          const safeUrl = validateExternalHttpsUrl(parsed.data.url);
          if (safeUrl) {
            void shell.openExternal(safeUrl);
          }
          return;
        }
        if (parsed.data.kind === 'encrypt') {
          const { id, plaintext } = parsed.data;
          void (async () => {
            try {
              const available = await safeStorage.isAsyncEncryptionAvailable();
              const weakLinux =
                process.platform === 'linux' &&
                safeStorage.getSelectedStorageBackend() === 'basic_text';
              if (!available || weakLinux) {
                child.postMessage({
                  kind: 'cryptoResult',
                  id,
                  ok: false,
                  error: 'VAULT_UNAVAILABLE',
                });
                return;
              }
              const encrypted = await safeStorage.encryptStringAsync(plaintext);
              child.postMessage({
                kind: 'cryptoResult',
                id,
                ok: true,
                value: encrypted.toString('base64'),
              });
            } catch {
              child.postMessage({
                kind: 'cryptoResult',
                id,
                ok: false,
                error: 'VAULT_UNAVAILABLE',
              });
            }
          })();
          return;
        }
        if (parsed.data.kind === 'decrypt') {
          const { id, ciphertext } = parsed.data;
          void (async () => {
            try {
              const available = await safeStorage.isAsyncEncryptionAvailable();
              const weakLinux =
                process.platform === 'linux' &&
                safeStorage.getSelectedStorageBackend() === 'basic_text';
              if (!available || weakLinux) {
                child.postMessage({
                  kind: 'cryptoResult',
                  id,
                  ok: false,
                  error: 'VAULT_UNAVAILABLE',
                });
                return;
              }
              const { result } = await safeStorage.decryptStringAsync(
                Buffer.from(ciphertext, 'base64'),
              );
              child.postMessage({
                kind: 'cryptoResult',
                id,
                ok: true,
                value: result,
              });
            } catch {
              child.postMessage({
                kind: 'cryptoResult',
                id,
                ok: false,
                error: 'DECRYPT_FAILED',
              });
            }
          })();
        }
      });

      return {
        send(msg) {
          child.postMessage(msg);
        },
        onMessage(cb) {
          child.on('message', cb);
        },
        onExit(cb) {
          child.on('exit', (code) => {
            if (activeUtility === child) {
              activeUtility = null;
            }
            cb(code);
          });
        },
        kill() {
          child.kill();
        },
      };
    },
  });
}

function createMainWindow(): BrowserWindow {
  const workAreas = screen.getAllDisplays().map((d) => d.workArea);
  const bounds = loadWindowBounds(getWindowStatePath(), workAreas);

  const win = new BrowserWindow({
    title: 'Athanga',
    width: bounds.width,
    height: bounds.height,
    ...(bounds.x !== undefined ? { x: bounds.x } : {}),
    ...(bounds.y !== undefined ? { y: bounds.y } : {}),
    show: !isSmokeMode,
    backgroundColor: '#ffffff',
    autoHideMenuBar: true,
    webPreferences: {
      preload: join(import.meta.dirname, '../preload/index.cjs'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      webSecurity: true,
      allowRunningInsecureContent: false,
      devTools: isDev,
    },
  });

  if (bounds.isMaximized && !isSmokeMode) {
    win.maximize();
  }

  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', (event, targetUrl) => {
    if (!isAllowedNavigation(targetUrl, devOrigin)) {
      event.preventDefault();
    }
  });

  win.on('close', () => {
    if (!isSmokeMode && !win.isDestroyed()) {
      const current = win.getNormalBounds();
      saveWindowBounds(getWindowStatePath(), {
        x: current.x,
        y: current.y,
        width: current.width,
        height: current.height,
        isMaximized: win.isMaximized(),
      });
    }
  });

  if (devServerUrl) {
    void win.loadURL(devServerUrl);
  } else {
    void win.loadURL(`${APP_ORIGIN}/index.html`);
  }

  return win;
}

async function waitForCoreState(target: CoreStatus['state'], timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (supervisor?.getStatus().state === target) {
      return;
    }
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(
    `Timed out waiting for Core state "${target}" (got "${supervisor?.getStatus().state}")`,
  );
}

async function waitForRendererReady(win: BrowserWindow, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const ready = await win.webContents
      .executeJavaScript(
        `document.querySelector('[data-testid="port-status"]')?.textContent === 'connected'`,
      )
      .catch(() => false);
    if (ready) {
      return;
    }
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error('Timed out waiting for renderer port connection');
}

async function runSmokeChecks(win: BrowserWindow): Promise<void> {
  const failures: string[] = [];
  const check = (name: string, ok: boolean, detail?: string) => {
    if (!ok) {
      failures.push(`${name}${detail ? `: ${detail}` : ''}`);
    }
  };

  try {
    await waitForCoreState('ready');
    await waitForRendererReady(win);
    check('core-initial-ready', true);

    const headersProbe = await win.webContents.executeJavaScript(`
      (async () => {
        const res = await fetch(window.location.href);
        return res.headers.get('content-security-policy');
      })();
    `);
    check(
      'csp-header-present',
      typeof headersProbe === 'string' && headersProbe.includes("script-src 'self'"),
      String(headersProbe),
    );

    const globals = await win.webContents.executeJavaScript(`
      ({
        hasRequire: typeof window.require !== 'undefined',
        hasProcess: typeof window.process !== 'undefined',
        shellKeys: Object.keys(window.athangaShell || {}).sort(),
      });
    `);
    check('no-require', globals.hasRequire === false);
    check('no-process', globals.hasProcess === false);
    check(
      'minimal-preload-keys',
      JSON.stringify(globals.shellKeys) ===
        JSON.stringify([
          'connectCore',
          'getCoreStatus',
          'onCoreStatus',
          'openExternal',
          'pickFolder',
          'platform',
        ]),
      JSON.stringify(globals.shellKeys),
    );

    const openedWindow = await win.webContents.executeJavaScript(
      `Boolean(window.open('https://example.com'))`,
    );
    check('new-window-blocked', openedWindow === false);

    let navBlocked = true;
    const navListener = () => {
      navBlocked = false;
    };
    win.webContents.once('did-navigate', navListener);
    await win.webContents.executeJavaScript(`window.location.href = 'https://example.com'`);
    await new Promise((r) => setTimeout(r, 150));
    win.webContents.removeListener('did-navigate', navListener);
    check('navigation-blocked', navBlocked && win.webContents.getURL().startsWith(APP_ORIGIN));

    const clickTab = async (label: string) => {
      await win.webContents.executeJavaScript(
        `Array.from(document.querySelectorAll('nav button')).find(b => b.textContent?.trim() === ${JSON.stringify(label)})?.click()`,
      );
      await new Promise((r) => setTimeout(r, 120));
    };

    // WP-08: Chat screen opens by default.
    await new Promise((r) => setTimeout(r, 150));
    const hasChatDefault = (await win.webContents.executeJavaScript(
      `Boolean(document.querySelector('[data-testid="chat-screen"]'))`,
    )) as boolean;
    check('chat-screen-default', hasChatDefault);

    // Navigate to Settings -> Keys & providers for existing WP-04/WP-06 checks.
    await clickTab('Settings');
    await clickTab('Keys & providers');
    await new Promise((r) => setTimeout(r, 150));
    const initialKeyRows = (await win.webContents.executeJavaScript(
      `document.querySelectorAll('[data-vault-label]').length`,
    )) as number;
    if (initialKeyRows === 0) {
      const hasGuide = (await win.webContents.executeJavaScript(
        `Boolean(document.querySelector('[data-testid="first-start-guide"]'))`,
      )) as boolean;
      check('first-start-guide-shown', hasGuide);
    }

    // WP-04/WP-06: add a fake API key via real Windows DPAPI safeStorage before Core restart.
    const smokeSecret = 'gsk_smoke_dpapi_secret_5678';
    await win.webContents.executeJavaScript(`
      (() => {
        const setSelect = (sel, val) => {
          const el = document.querySelector(sel);
          if (!el) return;
          const setter = Object.getOwnPropertyDescriptor(window.HTMLSelectElement.prototype, 'value').set;
          setter.call(el, val);
          el.dispatchEvent(new Event('change', { bubbles: true }));
        };
        const setInput = (sel, val) => {
          const el = document.querySelector(sel);
          if (!el) return;
          const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
          setter.call(el, val);
          el.dispatchEvent(new Event('input', { bubbles: true }));
        };
        setSelect('select[aria-label="Key provider"]', 'groq');
        setInput('input[aria-label="Key label"]', 'smoke-key');
        setInput('input[aria-label="API key"]', ${JSON.stringify(smokeSecret)});
      })();
    `);
    await new Promise((r) => setTimeout(r, 80));
    await win.webContents.executeJavaScript(
      `Array.from(document.querySelectorAll('button')).find(b => b.textContent === 'Add key')?.click()`,
    );
    await new Promise((r) => setTimeout(r, 300));
    const vaultUiAfterAdd = (await win.webContents.executeJavaScript(`
      ({
        hasRow: Boolean(document.querySelector('[data-vault-label="smoke-key"]')),
        keyInputEmpty: (document.querySelector('input[aria-label="API key"]')?.value || '') === '',
        bodyText: document.body.textContent || '',
      });
    `)) as { hasRow: boolean; keyInputEmpty: boolean; bodyText: string };
    check('vault-key-added', vaultUiAfterAdd.hasRow);
    check('vault-input-cleared', vaultUiAfterAdd.keyInputEmpty);
    check('vault-secret-not-in-dom', !vaultUiAfterAdd.bodyText.includes(smokeSecret));

    // Confirm plaintext key appears nowhere on disk (vault.json, athanga.db, core.jsonl).
    const userDataDir = app.getPath('userData');
    const vaultDisk = readFileSync(join(userDataDir, 'vault.json'), 'utf8');
    const dbDisk = readFileSync(join(userDataDir, 'athanga.db'), 'latin1');
    check('vault-secret-not-in-vault-json', !vaultDisk.includes(smokeSecret));
    check('vault-secret-not-in-sqlite', !dbDisk.includes(smokeSecret));
    try {
      const logDisk = readFileSync(join(userDataDir, 'logs', 'core.jsonl'), 'utf8');
      check('vault-secret-not-in-logs', !logDisk.includes(smokeSecret));
    } catch {
      check('vault-secret-not-in-logs', true);
    }

    // WP-06: disable and re-enable the smoke key.
    await win.webContents.executeJavaScript(`
      (() => {
        const row = document.querySelector('[data-vault-label="smoke-key"]');
        const btn = row && Array.from(row.querySelectorAll('button')).find(b => b.textContent === 'Disable');
        btn?.click();
      })();
    `);
    await new Promise((r) => setTimeout(r, 250));
    const rowAfterDisable = (await win.webContents.executeJavaScript(
      `document.querySelector('[data-vault-label="smoke-key"]')?.textContent || ''`,
    )) as string;
    check('vault-key-disable-works', rowAfterDisable.includes('disabled'), rowAfterDisable);

    await win.webContents.executeJavaScript(`
      (() => {
        const row = document.querySelector('[data-vault-label="smoke-key"]');
        const btn = row && Array.from(row.querySelectorAll('button')).find(b => b.textContent === 'Enable');
        btn?.click();
      })();
    `);
    await new Promise((r) => setTimeout(r, 250));
    const rowAfterEnable = (await win.webContents.executeJavaScript(
      `document.querySelector('[data-vault-label="smoke-key"]')?.textContent || ''`,
    )) as string;
    check('vault-key-enable-works', rowAfterEnable.includes('ready'), rowAfterEnable);

    // WP-06: Models tab — all catalog models shown + inline below-floor warning.
    await clickTab('Models');
    const planSelectInfo = (await win.webContents.executeJavaScript(`
      (() => {
        const sel = document.querySelector('select[aria-label="Priority model for plan"]');
        if (!sel) return { found: false, hasFree: false };
        const options = Array.from(sel.querySelectorAll('option')).map(o => o.value);
        return { found: true, hasFree: options.includes('openrouter/openrouter/free') };
      })();
    `)) as { found: boolean; hasFree: boolean };
    check(
      'models-tab-shows-all-models',
      planSelectInfo.found && planSelectInfo.hasFree,
      JSON.stringify(planSelectInfo),
    );

    if (planSelectInfo.hasFree) {
      await win.webContents.executeJavaScript(`
        (() => {
          const sel = document.querySelector('select[aria-label="Priority model for plan"]');
          if (!sel) return;
          const setter = Object.getOwnPropertyDescriptor(window.HTMLSelectElement.prototype, 'value').set;
          setter.call(sel, 'openrouter/openrouter/free');
          sel.dispatchEvent(new Event('change', { bubbles: true }));
        })();
      `);
      await new Promise((r) => setTimeout(r, 250));
      const warningText = (await win.webContents.executeJavaScript(
        `document.querySelector('[data-testid="quality-warning-plan"]')?.textContent || ''`,
      )) as string;
      check(
        'models-below-floor-warning-shown',
        warningText.includes('Warning:') && warningText.includes('plan'),
        warningText,
      );
      // Reset priority back to Auto so user state stays clean.
      await win.webContents.executeJavaScript(`
        (() => {
          const sel = document.querySelector('select[aria-label="Priority model for plan"]');
          if (!sel) return;
          const setter = Object.getOwnPropertyDescriptor(window.HTMLSelectElement.prototype, 'value').set;
          setter.call(sel, '');
          sel.dispatchEvent(new Event('change', { bubbles: true }));
        })();
      `);
      await new Promise((r) => setTimeout(r, 200));
    }

    // WP-15: Extensions & Scopes tabs render cleanly with plain empty/status states.
    await clickTab('Extensions');
    const extText = (await win.webContents.executeJavaScript(`document.body.innerText`)) as string;
    check(
      'extensions-tab-renders',
      extText.includes('Extensions') && extText.includes('MCP servers'),
    );

    await clickTab('Scopes');
    const scopesText = (await win.webContents.executeJavaScript(
      `document.body.innerText`,
    )) as string;
    check(
      'scopes-tab-renders',
      scopesText.includes('Scopes') &&
        scopesText.includes('Built-in tools') &&
        scopesText.includes('WP-28'),
    );

    // WP-09: Permissions tab — trigger fake chained execute tool -> approval box -> Deny -> audit log.
    await clickTab('Permissions');
    await win.webContents.executeJavaScript(
      `Array.from(document.querySelectorAll('button')).find(b => b.textContent?.trim() === 'Fake Execute (chained)')?.click()`,
    );
    await new Promise((r) => setTimeout(r, 250));
    const approvalTargetText = (await win.webContents.executeJavaScript(
      `document.querySelector('[data-testid="approval-target"]')?.textContent || ''`,
    )) as string;
    check(
      'approval-box-shows-exact-command',
      approvalTargetText.includes('npm test && del /s .'),
      approvalTargetText,
    );
    await win.webContents.executeJavaScript(
      `Array.from(document.querySelectorAll('[data-testid="approval-banner"] button')).find(b => b.textContent?.trim() === 'Deny')?.click()`,
    );
    await new Promise((r) => setTimeout(r, 250));
    const auditText = (await win.webContents.executeJavaScript(
      `document.querySelector('[data-testid="audit-table"]')?.textContent || ''`,
    )) as string;
    check('audit-log-records-decision', auditText.includes('deny'), auditText);

    // WP-02/WP-03: System test tab.
    await clickTab('System test');
    await win.webContents.executeJavaScript(
      `Array.from(document.querySelectorAll('button')).find(b => b.textContent === 'Ping')?.click()`,
    );
    await new Promise((r) => setTimeout(r, 150));
    const pingText = (await win.webContents.executeJavaScript(
      `document.querySelector('[data-testid="ping-reply"]')?.textContent || ''`,
    )) as string;
    check('system-ping-roundtrip', pingText.includes('Pong: "hello"'), pingText);

    // WP-03: create a thread before Core restart so persistence is verified across restarts.
    const smokeThreadTitle = `smoke-${Date.now()}`;
    await win.webContents.executeJavaScript(`
      (() => {
        const input = document.querySelector('input[aria-label="New thread title"]');
        if (!input) return;
        const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
        setter.call(input, ${JSON.stringify(smokeThreadTitle)});
        input.dispatchEvent(new Event('input', { bubbles: true }));
      })();
    `);
    await new Promise((r) => setTimeout(r, 80));
    await win.webContents.executeJavaScript(
      `Array.from(document.querySelectorAll('button')).find(b => b.textContent === 'Create thread')?.click()`,
    );
    await new Promise((r) => setTimeout(r, 200));
    const threadCreated = (await win.webContents.executeJavaScript(
      `Boolean(document.querySelector('[data-thread-title="${smokeThreadTitle}"]'))`,
    )) as boolean;
    check('thread-created', threadCreated);

    // WP-02: reload mid-countdown -> same coreInstanceId, no missing/duplicate events.
    const coreIdBeforeReload = (await win.webContents.executeJavaScript(
      `document.querySelector('[data-testid="core-id"]')?.textContent || ''`,
    )) as string;
    await win.webContents.executeJavaScript(
      `Array.from(document.querySelectorAll('button')).find(b => b.textContent === 'Countdown')?.click()`,
    );
    await new Promise((r) => setTimeout(r, 150));
    const seqBeforeReload = (await win.webContents.executeJavaScript(`
      (() => {
        const items = Array.from(document.querySelectorAll('[data-testid="event-list"] li')).map(li => li.textContent || '');
        const seqs = items.map(t => Number((t.match(/^\\[#(\\d+)\\]/) || [])[1])).filter(n => !Number.isNaN(n));
        return seqs.length > 0 ? Math.max(...seqs) : 0;
      })();
    `)) as number;
    check('countdown-started-before-reload', seqBeforeReload >= 1, String(seqBeforeReload));

    const reloaded = new Promise<void>((resolve) => {
      win.webContents.once('did-finish-load', () => resolve());
    });
    win.webContents.reload();
    await reloaded;
    await waitForRendererReady(win);
    await clickTab('Settings');
    await clickTab('System test');

    const coreIdAfterReload = (await win.webContents.executeJavaScript(
      `document.querySelector('[data-testid="core-id"]')?.textContent || ''`,
    )) as string;
    check(
      'reload-keeps-core-instance-id',
      coreIdBeforeReload !== '-' && coreIdBeforeReload === coreIdAfterReload,
      `${coreIdBeforeReload} vs ${coreIdAfterReload}`,
    );

    // Wait for countdown to finish (5 * 500ms = 2.5s max).
    await new Promise((r) => setTimeout(r, 2_800));
    const replayInfo = (await win.webContents.executeJavaScript(`
      (() => {
        const items = Array.from(document.querySelectorAll('[data-testid="event-list"] li')).map(li => li.textContent || '');
        const seqs = items.map(t => Number((t.match(/^\\[#(\\d+)\\]/) || [])[1])).filter(n => !Number.isNaN(n));
        return { seqs, items };
      })();
    `)) as { seqs: number[]; items: string[] };

    const seqs = replayInfo.seqs;
    const uniqueCount = new Set(seqs).size;
    let contiguous = seqs.length > 0 && seqs[0] === seqBeforeReload + 1;
    for (let i = 1; i < seqs.length; i += 1) {
      if (seqs[i] !== (seqs[i - 1] ?? 0) + 1) {
        contiguous = false;
      }
    }
    check(
      'reload-no-gaps-no-dupes',
      uniqueCount === seqs.length && contiguous && replayInfo.items.some((t) => t.includes('done')),
      JSON.stringify({ seqBeforeReload, seqs }),
    );

    // WP-02: kill Core mid-countdown -> auto-restart with new coreInstanceId and CORE_RESTARTED notice.
    await win.webContents.executeJavaScript(
      `Array.from(document.querySelectorAll('button')).find(b => b.textContent === 'Countdown')?.click()`,
    );
    await new Promise((r) => setTimeout(r, 150));
    supervisor?.killActive();
    await waitForCoreState('restarting', 3_000).catch(() => {
      // Restart may complete quickly.
    });
    await waitForCoreState('ready', 10_000);
    await waitForRendererReady(win);
    await new Promise((r) => setTimeout(r, 150));

    const afterCrash = (await win.webContents.executeJavaScript(`
      ({
        coreId: document.querySelector('[data-testid="core-id"]')?.textContent || '',
        notice: document.querySelector('[data-testid="notice"]')?.textContent || '',
      });
    `)) as { coreId: string; notice: string };
    check(
      'core-restarted-new-instance-id',
      afterCrash.coreId !== '-' && afterCrash.coreId !== coreIdAfterReload,
      `${coreIdAfterReload} -> ${afterCrash.coreId}`,
    );
    check(
      'core-restarted-notice-shown',
      afterCrash.notice.includes('CORE_RESTARTED'),
      afterCrash.notice,
    );

    // WP-03: verify thread persisted across Core restart (already on System test tab), then delete cleanly.
    await new Promise((r) => setTimeout(r, 200));
    const persisted = (await win.webContents.executeJavaScript(
      `Boolean(document.querySelector('[data-thread-title="${smokeThreadTitle}"]'))`,
    )) as boolean;
    check('thread-persisted-across-core-restart', persisted);

    await win.webContents.executeJavaScript(`
      (() => {
        window.confirm = () => true;
        const row = document.querySelector('[data-thread-title="${smokeThreadTitle}"]');
        const del = row && Array.from(row.querySelectorAll('button')).find(b => b.textContent === 'Delete');
        del?.click();
      })();
    `);
    await new Promise((r) => setTimeout(r, 200));
    const deleted = (await win.webContents.executeJavaScript(
      `!document.querySelector('[data-thread-title="${smokeThreadTitle}"]')`,
    )) as boolean;
    check('thread-deleted-cleanly', deleted);

    // WP-04/WP-06: switch back to Keys & providers, verify saved key persisted (..5678, ready), then delete.
    await clickTab('Keys & providers');
    await new Promise((r) => setTimeout(r, 150));
    const vaultAfterRestart = (await win.webContents.executeJavaScript(`
      document.querySelector('[data-vault-label="smoke-key"]')?.textContent || '';
    `)) as string;
    check(
      'vault-key-persisted-across-restart',
      vaultAfterRestart.includes('..5678') && vaultAfterRestart.includes('ready'),
      vaultAfterRestart,
    );
    await win.webContents.executeJavaScript(`
      (() => {
        window.confirm = () => true;
        const row = document.querySelector('[data-vault-label="smoke-key"]');
        const del = row && Array.from(row.querySelectorAll('button')).find(b => b.textContent === 'Delete');
        del?.click();
      })();
    `);
    await new Promise((r) => setTimeout(r, 250));
    const vaultDeleted = (await win.webContents.executeJavaScript(
      `!document.querySelector('[data-vault-label="smoke-key"]')`,
    )) as boolean;
    check('vault-key-deleted-cleanly', vaultDeleted);

    // Switch back to Chat cleanly to confirm navigation round-trip.
    await clickTab('Chat');
    const backToChat = (await win.webContents.executeJavaScript(
      `Boolean(document.querySelector('[data-testid="chat-screen"]'))`,
    )) as boolean;
    check('chat-nav-roundtrip', backToChat);
  } catch (err) {
    failures.push(`smoke-exception: ${err instanceof Error ? err.message : String(err)}`);
  }

  console.log(JSON.stringify({ ok: failures.length === 0, failures }));
  process.exitCode = failures.length === 0 ? 0 : 1;
  app.quit();
}

const gotLock = isSmokeMode ? true : app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) {
        mainWindow.restore();
      }
      mainWindow.focus();
    }
  });

  app.on('window-all-closed', () => {
    // Closing the window quits the app on all systems (locked decision §1.3).
    app.quit();
  });

  app.on('before-quit', (event) => {
    if (shutdownCompleted) {
      return;
    }
    if (!isQuitting) {
      isQuitting = true;
      event.preventDefault();
      void (async () => {
        await supervisor?.shutdown();
        shutdownCompleted = true;
        app.quit();
      })();
    }
  });

  void app.whenReady().then(() => {
    registerProtocolAndSecurity();
    registerIpcHandlers();
    supervisor = createCoreSupervisor();
    supervisor.start();
    mainWindow = createMainWindow();

    if (isSmokeMode) {
      mainWindow.webContents.once('did-finish-load', () => {
        if (mainWindow) {
          void runSmokeChecks(mainWindow);
        }
      });
    }
  });
}
