import { spawnManaged, type ManagedProcess, type ProcessRunResult } from '@athanga/shared/process';
import { CoreError } from '../router.js';
import { SafeFileAccess, resolveInsideRoot } from './files.js';
import type { GitService } from './git.js';
import type { Environment, ExecOptions, ShellOptions } from './types.js';

/**
 * Direct execution environment (M13-A, WP-10): operates on the user's project folder using
 * `SafeFileAccess`, `GitService`, and `spawnManaged` (`cleanEnv` + `killTree`).
 */
export class DirectEnvironment implements Environment {
  readonly kind = 'direct' as const;
  readonly root: string;
  readonly files: SafeFileAccess;

  private readonly git: GitService;
  private readonly activeProcesses = new Set<ManagedProcess>();

  constructor(rootPath: string, git: GitService) {
    this.files = new SafeFileAccess(rootPath);
    this.root = this.files.root;
    this.git = git;
  }

  exec(command: string, args: readonly string[] = [], opts: ExecOptions = {}): ManagedProcess {
    const cwd = opts.cwd ? resolveInsideRoot(this.root, opts.cwd) : this.root;
    const proc = spawnManaged(command, args, {
      cwd,
      timeoutMs: opts.timeoutMs,
      signal: opts.signal,
      extraEnv: opts.extraEnv,
      shell: opts.shell,
    });
    this.activeProcesses.add(proc);
    void proc.done
      .catch(() => {})
      .finally(() => {
        this.activeProcesses.delete(proc);
      });
    return proc;
  }

  execAndWait(
    command: string,
    args: readonly string[] = [],
    opts: ExecOptions = {},
  ): Promise<ProcessRunResult> {
    return this.exec(command, args, opts).done;
  }

  openShell(_opts?: ShellOptions): Promise<never> {
    return Promise.reject(
      new CoreError(
        'ENV_UNAVAILABLE',
        'Interactive terminal shells (node-pty) arrive in WP-14 (M14).',
      ),
    );
  }

  async diff(): Promise<string> {
    return this.git.diff(this.root);
  }

  async dispose(): Promise<void> {
    const running = [...this.activeProcesses];
    this.activeProcesses.clear();
    await Promise.allSettled(running.map((p) => p.kill()));
  }
}
