import { appendFile, mkdir, readdir, rename, stat, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { nowIso, type Redactor } from '@athanga/shared';

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

/** Minimal logger interface so a backend like Pino can replace the default writer later. */
export interface Logger {
  debug(msg: string, meta?: Record<string, unknown>): void;
  info(msg: string, meta?: Record<string, unknown>): void;
  warn(msg: string, meta?: Record<string, unknown>): void;
  error(msg: string, meta?: Record<string, unknown>): void;
  flush(): Promise<void>;
  close(): Promise<void>;
}

export interface RotatingJsonLoggerOptions {
  logsDir: string;
  redactor: Redactor;
  fileName?: string | undefined;
  /** Max size per active file before rotation (default 5 MB). */
  maxFileBytes?: number | undefined;
  /** Max combined retained log bytes (default 50 MB). */
  maxTotalBytes?: number | undefined;
  /** Max retention age in milliseconds (default 7 days). */
  maxAgeMs?: number | undefined;
  /** Delay before flushing buffered non-error records (default 200 ms). */
  flushIntervalMs?: number | undefined;
  now?: (() => number) | undefined;
}

const DEFAULT_FILE_NAME = 'core.jsonl';
const DEFAULT_MAX_FILE_BYTES = 5 * 1024 * 1024;
const DEFAULT_MAX_TOTAL_BYTES = 50 * 1024 * 1024;
const DEFAULT_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const DEFAULT_FLUSH_INTERVAL_MS = 200;

/**
 * Rotating JSONL file logger that scrubs every record through `Redactor`.
 * Buffers normal records to avoid blocking Core during busy streams, writes errors
 * immediately, serializes rotations safely on Windows, and flushes cleanly on shutdown.
 */
export class RotatingJsonLogger implements Logger {
  private readonly logsDir: string;
  private readonly redactor: Redactor;
  private readonly fileName: string;
  private readonly maxFileBytes: number;
  private readonly maxTotalBytes: number;
  private readonly maxAgeMs: number;
  private readonly flushIntervalMs: number;
  private readonly now: () => number;

  private buffer: string[] = [];
  private timer: NodeJS.Timeout | undefined;
  private writeChain: Promise<void> = Promise.resolve();
  private closed = false;
  private rotateSeq = 0;

  constructor(options: RotatingJsonLoggerOptions) {
    this.logsDir = options.logsDir;
    this.redactor = options.redactor;
    this.fileName = options.fileName ?? DEFAULT_FILE_NAME;
    this.maxFileBytes = options.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES;
    this.maxTotalBytes = options.maxTotalBytes ?? DEFAULT_MAX_TOTAL_BYTES;
    this.maxAgeMs = options.maxAgeMs ?? DEFAULT_MAX_AGE_MS;
    this.flushIntervalMs = options.flushIntervalMs ?? DEFAULT_FLUSH_INTERVAL_MS;
    this.now = options.now ?? (() => Date.now());
  }

  debug(msg: string, meta?: Record<string, unknown>): void {
    this.enqueue('debug', msg, meta, false);
  }

  info(msg: string, meta?: Record<string, unknown>): void {
    this.enqueue('info', msg, meta, false);
  }

  warn(msg: string, meta?: Record<string, unknown>): void {
    this.enqueue('warn', msg, meta, false);
  }

  error(msg: string, meta?: Record<string, unknown>): void {
    this.enqueue('error', msg, meta, true);
  }

  async flush(): Promise<void> {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    this.scheduleDrain();
    await this.writeChain;
  }

  async close(): Promise<void> {
    this.closed = true;
    await this.flush();
  }

  private enqueue(
    level: LogLevel,
    msg: string,
    meta: Record<string, unknown> | undefined,
    immediate: boolean,
  ): void {
    if (this.closed) {
      return;
    }
    const cleanEntry: Record<string, unknown> = {
      ts: nowIso(),
      level,
      msg: this.redactor.redactString(msg),
    };
    if (meta !== undefined) {
      cleanEntry['meta'] = this.redactor.redact(meta);
    }
    this.buffer.push(`${JSON.stringify(cleanEntry)}\n`);

    if (immediate) {
      if (this.timer) {
        clearTimeout(this.timer);
        this.timer = undefined;
      }
      this.scheduleDrain();
      return;
    }

    if (!this.timer) {
      this.timer = setTimeout(() => {
        this.timer = undefined;
        this.scheduleDrain();
      }, this.flushIntervalMs);
      this.timer.unref?.();
    }
  }

  private scheduleDrain(): void {
    if (this.buffer.length === 0) {
      return;
    }
    const chunk = this.buffer.join('');
    this.buffer = [];
    this.writeChain = this.writeChain
      .then(() => this.writeChunk(chunk))
      .catch(() => {
        // Logging failures must never crash Core.
      });
  }

  private async writeChunk(chunk: string): Promise<void> {
    await mkdir(this.logsDir, { recursive: true });
    const activePath = join(this.logsDir, this.fileName);

    let activeSize: number;
    try {
      activeSize = (await stat(activePath)).size;
    } catch {
      activeSize = 0;
    }

    if (activeSize > 0 && activeSize + Buffer.byteLength(chunk, 'utf8') > this.maxFileBytes) {
      const stamp = new Date(this.now()).toISOString().replace(/[:.]/g, '-');
      this.rotateSeq += 1;
      const rotatedPath = join(this.logsDir, `${this.fileName}.${stamp}-${this.rotateSeq}`);
      await rename(activePath, rotatedPath);
      await this.pruneOldFiles();
    }

    await appendFile(activePath, chunk, 'utf8');
  }

  private async pruneOldFiles(): Promise<void> {
    const entries = await readdir(this.logsDir);
    const prefix = `${this.fileName}.`;
    const candidates: Array<{ path: string; mtimeMs: number; size: number }> = [];
    const now = this.now();

    for (const name of entries) {
      if (!name.startsWith(prefix)) {
        continue;
      }
      const fullPath = join(this.logsDir, name);
      try {
        const info = await stat(fullPath);
        if (now - info.mtimeMs > this.maxAgeMs) {
          await unlink(fullPath);
          continue;
        }
        candidates.push({ path: fullPath, mtimeMs: info.mtimeMs, size: info.size });
      } catch {
        // Ignore files removed concurrently.
      }
    }

    // Delete oldest rotated files first until total size fits under maxTotalBytes.
    candidates.sort((a, b) => a.mtimeMs - b.mtimeMs);
    let total = candidates.reduce((sum, item) => sum + item.size, 0);
    for (const item of candidates) {
      if (total <= this.maxTotalBytes) {
        break;
      }
      try {
        await unlink(item.path);
        total -= item.size;
      } catch {
        // Ignore deletion race.
      }
    }
  }
}

/** No-op logger useful in unit tests that do not need disk output. */
export function createSilentLogger(): Logger {
  return {
    debug() {},
    info() {},
    warn() {},
    error() {},
    async flush() {},
    async close() {},
  };
}
