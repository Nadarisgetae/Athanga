import { existsSync, readFileSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { projectConfigV1Schema } from '@athanga/shared';
import { resolveInsideRoot } from '../env/files.js';
import type { FileWatcherService } from '../env/watcher.js';
import type { ProjectConfigLoadResult } from './types.js';

export const MAX_PROJECT_CONFIG_BYTES = 64 * 1024; // 64 KB
const PROJECT_CONFIG_REL_PATH = '.athanga/config.json';

interface CachedEntry {
  result: ProjectConfigLoadResult;
  unwatch?: (() => void) | undefined;
}

function normKey(p: string): string {
  const abs = resolve(p);
  return process.platform === 'win32' ? abs.toLowerCase() : abs;
}

/**
 * Loads, validates, and caches `.athanga/config.json` (F-08, WP-12).
 * - Checks real-path containment via `resolveInsideRoot()`.
 * - Enforces 64 KB size cap.
 * - Strictly validates against `projectConfigV1Schema` (rejects keys, trust, permissions).
 * - Invalidates cache automatically when `FileWatcherService` observes changes to `.athanga/config.json`.
 */
export class ProjectConfigLoader {
  private readonly watcher: FileWatcherService | null;
  private readonly cache = new Map<string, CachedEntry>();

  constructor(watcher: FileWatcherService | null = null) {
    this.watcher = watcher;
  }

  invalidate(projectPath: string): void {
    const key = normKey(projectPath);
    const existing = this.cache.get(key);
    if (existing) {
      existing.unwatch?.();
      this.cache.delete(key);
    }
  }

  load(projectPath: string): ProjectConfigLoadResult {
    const key = normKey(projectPath);
    const cached = this.cache.get(key);
    if (cached) {
      return cached.result;
    }

    const result = this.readAndValidate(projectPath);
    let unwatch: (() => void) | undefined;
    if (this.watcher && existsSync(projectPath)) {
      try {
        unwatch = this.watcher.subscribe(projectPath, (ev) => {
          const changed = ev.path.replace(/\\/g, '/').toLowerCase();
          if (
            changed === PROJECT_CONFIG_REL_PATH ||
            changed.endsWith(`/${PROJECT_CONFIG_REL_PATH}`)
          ) {
            this.invalidate(projectPath);
          }
        });
      } catch {
        // Watching is best-effort; never crash config loading.
      }
    }

    this.cache.set(key, { result, unwatch });
    return result;
  }

  private readAndValidate(projectPath: string): ProjectConfigLoadResult {
    if (!existsSync(projectPath)) {
      return { config: null, warnings: [] };
    }

    // Throws PATH_OUTSIDE_PROJECT if `.athanga/config.json` escapes via symlink.
    const configAbs = resolveInsideRoot(projectPath, PROJECT_CONFIG_REL_PATH);
    if (!existsSync(configAbs)) {
      return { config: null, warnings: [] };
    }

    let size: number;
    try {
      size = statSync(configAbs).size;
    } catch {
      return { config: null, warnings: ['Could not inspect .athanga/config.json; ignored.'] };
    }

    if (size > MAX_PROJECT_CONFIG_BYTES) {
      return {
        config: null,
        warnings: [
          `.athanga/config.json is ${size} bytes (exceeds ${MAX_PROJECT_CONFIG_BYTES}-byte limit); ignored.`,
        ],
      };
    }

    let rawJson: unknown;
    try {
      const text = readFileSync(configAbs, 'utf8');
      rawJson = JSON.parse(text);
    } catch (err) {
      return {
        config: null,
        warnings: [
          `.athanga/config.json is invalid JSON (${err instanceof Error ? err.message : String(err)}); ignored.`,
        ],
      };
    }

    const parsed = projectConfigV1Schema.safeParse(rawJson);
    if (!parsed.success) {
      const details = parsed.error.issues
        .map((i) => `${i.path.join('.') || 'root'}: ${i.message}`)
        .join('; ');
      return {
        config: null,
        warnings: [
          `.athanga/config.json rejected (only version, models, scopes, and limits are allowed): ${details}`,
        ],
      };
    }

    return { config: parsed.data, warnings: [] };
  }

  dispose(): void {
    for (const entry of this.cache.values()) {
      entry.unwatch?.();
    }
    this.cache.clear();
  }
}
