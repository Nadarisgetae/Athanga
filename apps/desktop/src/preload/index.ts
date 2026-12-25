import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron';
import {
  SHELL_IPC_CHANNELS,
  type AthangaShell,
  type CoreStatus,
} from '../shared/shell-types.js';

// MessagePorts cannot pass through contextBridge directly, so forward to the page via postMessage.
ipcRenderer.on(SHELL_IPC_CHANNELS.corePortEvent, (event: IpcRendererEvent) => {
  window.postMessage(
    { type: SHELL_IPC_CHANNELS.corePortEvent },
    window.location.origin,
    event.ports,
  );
});

const shellApi: AthangaShell = {
  platform: process.platform as AthangaShell['platform'],
  connectCore: () => ipcRenderer.invoke(SHELL_IPC_CHANNELS.connectCore) as Promise<void>,
  getCoreStatus: () => ipcRenderer.invoke(SHELL_IPC_CHANNELS.getCoreStatus) as Promise<CoreStatus>,
  onCoreStatus: (cb) => {
    const listener = (_event: IpcRendererEvent, status: CoreStatus) => cb(status);
    ipcRenderer.on(SHELL_IPC_CHANNELS.coreStatusChanged, listener);
    return () => {
      ipcRenderer.removeListener(SHELL_IPC_CHANNELS.coreStatusChanged, listener);
    };
  },
  pickFolder: () => ipcRenderer.invoke(SHELL_IPC_CHANNELS.pickFolder) as Promise<string | null>,
  openExternal: (url) => ipcRenderer.invoke(SHELL_IPC_CHANNELS.openExternal, url) as Promise<void>,
};

contextBridge.exposeInMainWorld('athangaShell', shellApi);
