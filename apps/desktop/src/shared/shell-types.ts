export type CoreStatus =
  | { state: 'starting' }
  | { state: 'ready' }
  | { state: 'restarting'; attempt: number; maxAttempts: number }
  | { state: 'failed'; reason: string; logPath: string };

export interface AthangaShell {
  readonly platform: 'win32' | 'darwin' | 'linux';
  connectCore(): Promise<void>;
  getCoreStatus(): Promise<CoreStatus>;
  onCoreStatus(cb: (status: CoreStatus) => void): () => void;
  pickFolder(): Promise<string | null>;
  openExternal(url: string): Promise<void>;
}

export const SHELL_IPC_CHANNELS = {
  connectCore: 'athanga:connect-core',
  getCoreStatus: 'athanga:get-core-status',
  coreStatusChanged: 'athanga:core-status-changed',
  corePortEvent: 'athanga:core-port',
  pickFolder: 'athanga:pick-folder',
  openExternal: 'athanga:open-external',
} as const;
