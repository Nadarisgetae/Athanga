import { watch, type FSWatcher } from 'node:fs';
import { resolve } from 'node:path';
import type { FileChangeEvent } from './types.js';

const DEFAULT_IGNORED_SEGMENTS = new Set(['.git', 'node_modules']);

function isIgnoredPath(relPath: string, extraIgnored?: ReadonlySet<string>): boolean {
  const parts = relPath.replace(/\\/g, '/').split('/');
  for (const part of parts) {
    if (DEFAULT_IGNORED_SEGMENTS.has(part) || extraIgnored?.has(part)) {
      return true;
    }
  }
  return false;
}

export interface FileWatcherOptions {
  readonly debounceMs?: number | undefined;
  readonly ignoreSegments?: readonly string[] | undefined;
}

interface WatchedRoot {
  watcher: FSWatcher;
  listeners: Set<(ev: FileChangeEvent) => void>;
  timers: Map<string, NodeJS.Timeout>;
}

/**
 * Single shared FileWatcher service across Athanga (F-29).
 * Ignores `.git` and `node_modules` and debounces burst events.
 */
export class FileWatcherService {
  private readonly roots = new Map<string, WatchedRoot>();
  private readonly debounceMs: number;
  private readonly extraIgnored: Set<string>;

  constructor(options: FileWatcherOptions = {}) {
    this.debounceMs = options.debounceMs ?? 100;
    this.extraIgnored = new Set(options.ignoreSegments ?? []);
  }

  subscribe(rootPath: string, listener: (ev: FileChangeEvent) => void): () => void {
    const key = resolve(rootPath);
    let entry = this.roots.get(key);

    if (!entry) {
      const listeners = new Set<(ev: FileChangeEvent) => void>();
      const timers = new Map<string, NodeJS.Timeout>();

      const watcher = watch(key, { recursive: true }, (eventType, filename) => {
        if (!filename) return;
        const rel = String(filename).replace(/\\/g, '/');
        if (isIgnoredPath(rel, this.extraIgnored)) {
          return;
        }

        const existingTimer = timers.get(rel);
        if (existingTimer) {
          clearTimeout(existingTimer);
        }

        timers.set(
          rel,
          setTimeout(() => {
            timers.delete(rel);
            const ev: FileChangeEvent = {
              eventType: eventType === 'rename' ? 'rename' : 'change',
              path: rel,
              timestamp: new Date().toISOString(),
            };
            for (const cb of [...listeners]) {
              cb(ev);
            }
          }, this.debounceMs),
        );
      });

      entry = { watcher, listeners, timers };
      this.roots.set(key, entry);
    }

    entry.listeners.add(listener);

    return () => {
      const current = this.roots.get(key);
      if (!current) return;
      current.listeners.delete(listener);
      if (current.listeners.size === 0) {
        for (const t of current.timers.values()) {
          clearTimeout(t);
        }
        current.timers.clear();
        current.watcher.close();
        this.roots.delete(key);
      }
    };
  }

  closeAll(): void {
    for (const entry of this.roots.values()) {
      for (const t of entry.timers.values()) {
        clearTimeout(t);
      }
      entry.timers.clear();
      entry.watcher.close();
    }
    this.roots.clear();
  }
}
