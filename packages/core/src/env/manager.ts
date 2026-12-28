import { existsSync, realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { CoreError } from '../router.js';
import { DirectEnvironment } from './direct.js';
import { GitService } from './git.js';
import type { Environment, EnvironmentKind, EnvironmentPolicy } from './types.js';
import { FileWatcherService } from './watcher.js';

function normPath(p: string): string {
  const abs = resolve(p);
  return process.platform === 'win32' ? abs.toLowerCase() : abs;
}

/** Policy stub returning `direct` by default until Worktree/Docker arrive in WP-16. */
export class DefaultDirectPolicy implements EnvironmentPolicy {
  selectKind(_context: { root: string; trusted?: boolean | undefined }): EnvironmentKind {
    return 'direct';
  }
}

export interface EnvManagerOptions {
  readonly git?: GitService | undefined;
  readonly watcher?: FileWatcherService | undefined;
  readonly policy?: EnvironmentPolicy | undefined;
  /** Returns granted folder paths from Main `ControlChannel` and `projects` table (F-02). */
  readonly isFolderGranted: (folderPath: string) => boolean;
}

/**
 * Creates and caches `Environment` instances after checking folder grants (F-02).
 * Owns the single `GitService` (F-04) and `FileWatcherService` (F-29).
 */
export class EnvManager {
  readonly git: GitService;
  readonly watcher: FileWatcherService;
  readonly policy: EnvironmentPolicy;

  private readonly isFolderGranted: (folderPath: string) => boolean;
  private readonly environments = new Map<string, Environment>();

  constructor(options: EnvManagerOptions) {
    this.git = options.git ?? new GitService();
    this.watcher = options.watcher ?? new FileWatcherService();
    this.policy = options.policy ?? new DefaultDirectPolicy();
    this.isFolderGranted = options.isFolderGranted;
  }

  private assertGranted(rootPath: string): string {
    if (!existsSync(rootPath)) {
      throw new CoreError('NOT_FOUND', `Folder not found: ${rootPath}`);
    }
    const real = realpathSync(resolve(rootPath));
    if (!this.isFolderGranted(rootPath) && !this.isFolderGranted(real)) {
      throw new CoreError(
        'PERMISSION_DENIED',
        `Folder "${rootPath}" has not been granted by the user. Pick it via the folder dialog first.`,
      );
    }
    return real;
  }

  getEnvironment(rootPath: string): Environment {
    const real = this.assertGranted(rootPath);
    const key = normPath(real);
    let env = this.environments.get(key);
    if (!env) {
      env = new DirectEnvironment(real, this.git);
      this.environments.set(key, env);
    }
    return env;
  }

  async disposeAll(): Promise<void> {
    this.watcher.closeAll();
    const all = [...this.environments.values()];
    this.environments.clear();
    await Promise.allSettled(all.map((env) => env.dispose()));
  }
}
