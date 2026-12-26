import { mkdirSync } from 'node:fs';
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

async function runSmokeChecks(win: BrowserWindow): Promise<void> {
  const failures: string[] = [];
  const check = (name: string, ok: boolean, detail?: string) => {
    if (!ok) {
      failures.push(`${name}${detail ? `: ${detail}` : ''}`);
    }
  };

  try {
    await waitForCoreState('ready');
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

    // Kill Core stub and confirm automatic restart brings it back to ready.
    supervisor?.killActive();
    await waitForCoreState('restarting', 3_000).catch(() => {
      // Restart may be fast enough to transition directly back to starting/ready.
    });
    await waitForCoreState('ready', 10_000);
    check('core-restarted-after-kill', true);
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
