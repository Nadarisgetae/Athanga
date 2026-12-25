import { backoffDelayMs, controlMessageSchema, type ControlMessage } from '@athanga/shared';
import type { CoreStatus } from '../shared/shell-types.js';

export interface CoreProcessHandle {
  send(msg: ControlMessage): void;
  onMessage(cb: (raw: unknown) => void): void;
  onExit(cb: (code: number) => void): void;
  kill(): void;
}

export interface CoreSupervisorOptions {
  dataDir: string;
  logsDir: string;
  maxRestarts?: number | undefined;
  restartWindowMs?: number | undefined;
  readyTimeoutMs?: number | undefined;
  shutdownTimeoutMs?: number | undefined;
  baseBackoffMs?: number | undefined;
  maxBackoffMs?: number | undefined;
  spawnCore: () => CoreProcessHandle;
  onStatus?: ((status: CoreStatus) => void) | undefined;
  now?: (() => number) | undefined;
  wait?: ((ms: number) => Promise<void>) | undefined;
}

const DEFAULT_MAX_RESTARTS = 3;
const DEFAULT_RESTART_WINDOW_MS = 60_000;
const DEFAULT_READY_TIMEOUT_MS = 10_000;
const DEFAULT_SHUTDOWN_TIMEOUT_MS = 5_000;
const DEFAULT_BASE_BACKOFF_MS = 500;
const DEFAULT_MAX_BACKOFF_MS = 4_000;

interface ResolvedOptions {
  dataDir: string;
  logsDir: string;
  maxRestarts: number;
  restartWindowMs: number;
  readyTimeoutMs: number;
  shutdownTimeoutMs: number;
  baseBackoffMs: number;
  maxBackoffMs: number;
  spawnCore: () => CoreProcessHandle;
  onStatus?: ((status: CoreStatus) => void) | undefined;
  now: () => number;
  wait: (ms: number) => Promise<void>;
}

/**
 * Supervises the Core utility process: sends `paths`, waits for `ready`,
 * restarts with backoff up to `maxRestarts` inside `restartWindowMs`,
 * forwards `folderGrant`, and performs graceful `shutdown` with force-kill fallback.
 */
export class CoreSupervisor {
  private readonly options: ResolvedOptions;

  private handle: CoreProcessHandle | null = null;
  private status: CoreStatus = { state: 'starting' };
  private stopping = false;
  private crashTimestamps: number[] = [];
  private readyTimer: NodeJS.Timeout | undefined;
  private exitResolvers: Array<() => void> = [];
  private generation = 0;

  constructor(options: CoreSupervisorOptions) {
    this.options = {
      dataDir: options.dataDir,
      logsDir: options.logsDir,
      spawnCore: options.spawnCore,
      maxRestarts: options.maxRestarts ?? DEFAULT_MAX_RESTARTS,
      restartWindowMs: options.restartWindowMs ?? DEFAULT_RESTART_WINDOW_MS,
      readyTimeoutMs: options.readyTimeoutMs ?? DEFAULT_READY_TIMEOUT_MS,
      shutdownTimeoutMs: options.shutdownTimeoutMs ?? DEFAULT_SHUTDOWN_TIMEOUT_MS,
      baseBackoffMs: options.baseBackoffMs ?? DEFAULT_BASE_BACKOFF_MS,
      maxBackoffMs: options.maxBackoffMs ?? DEFAULT_MAX_BACKOFF_MS,
      onStatus: options.onStatus,
      now: options.now ?? (() => Date.now()),
      wait: options.wait ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms))),
    };
  }

  getStatus(): CoreStatus {
    return this.status;
  }

  getHandle(): CoreProcessHandle | null {
    return this.handle;
  }

  /** Launches Core and begins supervising it. */
  start(): void {
    this.stopping = false;
    this.spawnAttempt();
  }

  /** Sends a folder grant from Main's native dialog to Core over the control channel. */
  sendFolderGrant(path: string): boolean {
    if (!this.handle || this.status.state === 'failed') {
      return false;
    }
    this.handle.send({ kind: 'folderGrant', path });
    return true;
  }

  /** Requests graceful shutdown and force-kills Core if it does not exit before timeout. */
  async shutdown(): Promise<void> {
    this.stopping = true;
    this.clearReadyTimer();

    const current = this.handle;
    if (!current) {
      return;
    }

    const exited = new Promise<void>((resolve) => {
      this.exitResolvers.push(resolve);
    });

    try {
      current.send({ kind: 'shutdown' });
    } catch {
      current.kill();
    }

    let timeout: NodeJS.Timeout | undefined;
    const timedOut = new Promise<boolean>((resolve) => {
      timeout = setTimeout(() => resolve(true), this.options.shutdownTimeoutMs);
    });

    const didTimeout = await Promise.race([exited.then(() => false), timedOut]);
    if (timeout) {
      clearTimeout(timeout);
    }
    if (didTimeout && this.handle === current) {
      current.kill();
      await exited;
    }
  }

  /** Terminates the active Core process (used by smoke tests to trigger crash recovery). */
  killActive(): void {
    this.handle?.kill();
  }

  private setStatus(next: CoreStatus): void {
    this.status = next;
    this.options.onStatus?.(next);
  }

  private clearReadyTimer(): void {
    if (this.readyTimer) {
      clearTimeout(this.readyTimer);
      this.readyTimer = undefined;
    }
  }

  private spawnAttempt(): void {
    const gen = ++this.generation;
    this.setStatus({ state: 'starting' });

    const handle = this.options.spawnCore();
    this.handle = handle;

    let exitedForGen = false;

    this.readyTimer = setTimeout(() => {
      if (gen !== this.generation || this.stopping || this.status.state === 'ready') {
        return;
      }
      handle.kill();
    }, this.options.readyTimeoutMs);

    handle.onMessage((raw) => {
      if (gen !== this.generation) {
        return;
      }
      const parsed = controlMessageSchema.safeParse(raw);
      if (!parsed.success) {
        return;
      }
      if (parsed.data.kind === 'ready') {
        this.clearReadyTimer();
        this.setStatus({ state: 'ready' });
      }
    });

    handle.onExit((code) => {
      if (exitedForGen) {
        return;
      }
      exitedForGen = true;
      if (gen === this.generation) {
        this.clearReadyTimer();
        this.handle = null;
      }
      const resolvers = this.exitResolvers.splice(0);
      for (const resolve of resolvers) {
        resolve();
      }
      if (gen !== this.generation || this.stopping) {
        return;
      }
      void this.handleCrash(`Core exited unexpectedly (code ${code})`);
    });

    handle.send({
      kind: 'paths',
      dataDir: this.options.dataDir,
      logsDir: this.options.logsDir,
    });
  }

  private async handleCrash(reason: string): Promise<void> {
    const now = this.options.now();
    this.crashTimestamps = this.crashTimestamps.filter(
      (ts) => now - ts < this.options.restartWindowMs,
    );

    if (this.crashTimestamps.length >= this.options.maxRestarts) {
      this.setStatus({
        state: 'failed',
        reason: `${reason} — stopped after ${this.options.maxRestarts} restarts in 1 minute`,
        logPath: this.options.logsDir,
      });
      return;
    }

    this.crashTimestamps.push(now);
    const attempt = this.crashTimestamps.length;
    this.setStatus({
      state: 'restarting',
      attempt,
      maxAttempts: this.options.maxRestarts,
    });

    const delay = backoffDelayMs(attempt, this.options.baseBackoffMs, this.options.maxBackoffMs);
    await this.options.wait(delay);

    if (!this.stopping) {
      this.spawnAttempt();
    }
  }
}
