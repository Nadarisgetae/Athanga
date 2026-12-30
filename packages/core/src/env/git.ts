import { spawn } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { cleanEnv, spawnManaged, type ProcessRunResult } from '@athanga/shared/process';
import { CoreError } from '../router.js';
import type { GitCheckResult, GitCommitSummary, GitStatusEntry, GitStatusResult } from './types.js';

export interface GitServiceOptions {
  readonly gitBinary?: string | undefined;
  readonly timeoutMs?: number | undefined;
}

const DEFAULT_GIT_TIMEOUT_MS = 30_000;

/**
 * Single git wrapper across Athanga (F-04).
 * Uses `spawnManaged` with explicit argument arrays (`shell: false`) so arguments are never
 * shell-interpreted and child environments remain clean.
 */
export class GitService {
  private readonly gitBinary: string;
  private readonly timeoutMs: number;
  private lastCheck: GitCheckResult | null = null;

  constructor(options: GitServiceOptions = {}) {
    this.gitBinary = options.gitBinary ?? 'git';
    this.timeoutMs = options.timeoutMs ?? DEFAULT_GIT_TIMEOUT_MS;
  }

  /** Detects installed `git` and caches the result. Returns plain error message when missing. */
  async check(force = false): Promise<GitCheckResult> {
    if (this.lastCheck && !force) {
      return this.lastCheck;
    }
    try {
      const res = await spawnManaged(this.gitBinary, ['--version'], {
        timeoutMs: 5_000,
        shell: false,
      }).done;
      if (res.exitCode === 0) {
        this.lastCheck = { available: true, version: res.stdout.trim() };
      } else {
        this.lastCheck = {
          available: false,
          error: 'Git returned an error. Ensure Git is installed and available on PATH.',
        };
      }
    } catch {
      this.lastCheck = {
        available: false,
        error:
          'Git is not installed or not found on PATH. Install Git for Windows from https://git-scm.com/download/win and restart Athanga.',
      };
    }
    return this.lastCheck;
  }

  private async run(
    cwd: string,
    args: readonly string[],
    signal?: AbortSignal,
  ): Promise<ProcessRunResult> {
    const check = await this.check();
    if (!check.available) {
      throw new CoreError('ENV_UNAVAILABLE', check.error ?? 'Git is not available.');
    }
    try {
      return await spawnManaged(this.gitBinary, args, {
        cwd,
        timeoutMs: this.timeoutMs,
        signal,
        shell: false,
      }).done;
    } catch (err) {
      throw new CoreError(
        'ENV_UNAVAILABLE',
        `Could not execute git: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  async status(root: string): Promise<GitStatusResult> {
    const res = await this.run(root, ['status', '--porcelain=v1', '-b']);
    if (res.exitCode !== 0) {
      throw new CoreError('ENV_UNAVAILABLE', res.stderr.trim() || 'git status failed');
    }
    const lines = res.stdout.split(/\r?\n/).filter((l) => l.length > 0);
    let branch = 'unknown';
    const entries: GitStatusEntry[] = [];

    for (const line of lines) {
      if (line.startsWith('## ')) {
        branch = line.slice(3).split('...')[0]?.trim() || 'HEAD';
      } else if (line.length >= 4) {
        entries.push({
          status: line.slice(0, 2).trim(),
          path: line.slice(3).trim(),
        });
      }
    }

    return { branch, clean: entries.length === 0, entries };
  }

  async diff(
    root: string,
    options?: { staged?: boolean | undefined; path?: string | undefined },
  ): Promise<string> {
    const args = ['diff'];
    if (options?.staged) {
      args.push('--staged');
    }
    if (options?.path) {
      args.push('--', options.path);
    }
    const res = await this.run(root, args);
    return res.stdout;
  }

  async log(root: string, limit = 20): Promise<GitCommitSummary[]> {
    const safeLimit = Math.min(200, Math.max(1, Math.floor(limit)));
    const sep = '\x1f';
    const res = await this.run(root, [
      'log',
      `-n`,
      String(safeLimit),
      `--pretty=format:%H${sep}%an${sep}%aI${sep}%s`,
    ]);
    if (res.exitCode !== 0) {
      return [];
    }
    return res.stdout
      .split(/\r?\n/)
      .filter((l) => l.length > 0)
      .map((line) => {
        const [hash = '', author = '', date = '', message = ''] = line.split(sep);
        return { hash, author, date, message };
      });
  }

  async init(root: string): Promise<void> {
    const res = await this.run(root, ['init']);
    if (res.exitCode !== 0) {
      throw new CoreError('TOOL_FAILED', res.stderr.trim() || 'git init failed');
    }
  }

  async add(root: string, paths: readonly string[]): Promise<void> {
    if (paths.length === 0) return;
    const res = await this.run(root, ['add', '--', ...paths]);
    if (res.exitCode !== 0) {
      throw new CoreError('TOOL_FAILED', res.stderr.trim() || 'git add failed');
    }
  }

  async commit(
    root: string,
    message: string,
  ): Promise<{ exitCode: number | null; output: string }> {
    const res = await this.run(root, ['commit', '-m', message]);
    return {
      exitCode: res.exitCode,
      output: (res.stdout + res.stderr).trim(),
    };
  }

  // Worktree wrappers prepared for WP-16 (M13-B).
  async worktreeAdd(root: string, worktreePath: string, branchName: string): Promise<void> {
    const res = await this.run(root, ['worktree', 'add', '-b', branchName, worktreePath]);
    if (res.exitCode !== 0) {
      throw new CoreError('TOOL_FAILED', res.stderr.trim() || 'git worktree add failed');
    }
  }

  async worktreeRemove(root: string, worktreePath: string, force = false): Promise<void> {
    const args = ['worktree', 'remove'];
    if (force) args.push('--force');
    args.push(worktreePath);
    const res = await this.run(root, args);
    if (res.exitCode !== 0) {
      throw new CoreError('TOOL_FAILED', res.stderr.trim() || 'git worktree remove failed');
    }
  }

  /**
   * Executes git with explicit `extraEnv` (e.g. shadow `GIT_DIR`/`GIT_WORK_TREE`) and optional stdin.
   * Always uses `shell: false` and cleaned base env (`F-03`).
   */
  async runWithEnv(
    cwd: string,
    args: readonly string[],
    extraEnv: Record<string, string>,
    stdinText?: string,
    signal?: AbortSignal,
  ): Promise<ProcessRunResult> {
    const check = await this.check();
    if (!check.available) {
      throw new CoreError('ENV_UNAVAILABLE', check.error ?? 'Git is not available.');
    }
    if (stdinText === undefined) {
      return spawnManaged(this.gitBinary, args, {
        cwd,
        timeoutMs: this.timeoutMs,
        signal,
        extraEnv,
        shell: false,
      }).done;
    }
    return new Promise<ProcessRunResult>((resolve, reject) => {
      const child = spawn(this.gitBinary, args, {
        cwd,
        env: cleanEnv(undefined, process.env, extraEnv),
        shell: false,
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      const outChunks: Buffer[] = [];
      const errChunks: Buffer[] = [];
      child.stdout.on('data', (c: Buffer) => outChunks.push(c));
      child.stderr.on('data', (c: Buffer) => errChunks.push(c));
      const timer = setTimeout(() => child.kill(), this.timeoutMs);
      child.once('error', (err) => {
        clearTimeout(timer);
        reject(new CoreError('ENV_UNAVAILABLE', `Could not execute git: ${err.message}`));
      });
      child.once('close', (code) => {
        clearTimeout(timer);
        resolve({
          exitCode: code,
          stdout: Buffer.concat(outChunks).toString('utf8'),
          stderr: Buffer.concat(errChunks).toString('utf8'),
          timedOut: false,
          aborted: false,
        });
      });
      child.stdin.end(stdinText, 'utf8');
    });
  }

  /** Executes git returning raw stdout `Buffer` for byte-exact binary/CRLF snapshot restore. */
  async runWithEnvBinary(
    cwd: string,
    args: readonly string[],
    extraEnv: Record<string, string>,
  ): Promise<{ exitCode: number | null; stdoutBuffer: Buffer; stderr: string }> {
    const check = await this.check();
    if (!check.available) {
      throw new CoreError('ENV_UNAVAILABLE', check.error ?? 'Git is not available.');
    }
    return new Promise((resolve, reject) => {
      const child = spawn(this.gitBinary, args, {
        cwd,
        env: cleanEnv(undefined, process.env, extraEnv),
        shell: false,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      const outChunks: Buffer[] = [];
      const errChunks: Buffer[] = [];
      child.stdout.on('data', (c: Buffer) => outChunks.push(c));
      child.stderr.on('data', (c: Buffer) => errChunks.push(c));
      const timer = setTimeout(() => child.kill(), this.timeoutMs);
      child.once('error', (err) => {
        clearTimeout(timer);
        reject(new CoreError('ENV_UNAVAILABLE', `Could not execute git: ${err.message}`));
      });
      child.once('close', (code) => {
        clearTimeout(timer);
        resolve({
          exitCode: code,
          stdoutBuffer: Buffer.concat(outChunks),
          stderr: Buffer.concat(errChunks).toString('utf8'),
        });
      });
    });
  }

  async isGitRepo(root: string): Promise<boolean> {
    try {
      const res = await this.run(root, ['rev-parse', '--show-toplevel']);
      if (res.exitCode !== 0) {
        return false;
      }
      const top = res.stdout.trim();
      if (!top) {
        return false;
      }
      const norm = (p: string) => {
        const r = realpathSync(resolve(p));
        return process.platform === 'win32' ? r.toLowerCase() : r;
      };
      return norm(top) === norm(root);
    } catch {
      return false;
    }
  }

  async hasCommits(root: string): Promise<boolean> {
    const res = await this.run(root, ['rev-parse', '--verify', 'HEAD']);
    return res.exitCode === 0;
  }

  async currentBranch(root: string): Promise<string> {
    const res = await this.run(root, ['rev-parse', '--abbrev-ref', 'HEAD']);
    if (res.exitCode !== 0) {
      throw new CoreError('ENV_UNAVAILABLE', res.stderr.trim() || 'Could not determine branch.');
    }
    return res.stdout.trim();
  }

  async isClean(root: string): Promise<boolean> {
    const res = await this.run(root, ['status', '--porcelain=v1']);
    return res.exitCode === 0 && res.stdout.trim().length === 0;
  }

  async listIgnoredFiles(root: string): Promise<string[]> {
    const res = await this.run(root, [
      '-c',
      'core.quotepath=false',
      'ls-files',
      '--others',
      '--ignored',
      '--exclude-standard',
    ]);
    if (res.exitCode !== 0) {
      return [];
    }
    return res.stdout
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
  }

  async diffBetween(
    worktreeRoot: string,
    baseBranch: string,
    _projectRoot?: string,
  ): Promise<string> {
    const res = await this.run(worktreeRoot, ['diff', baseBranch]);
    return res.exitCode === 0 ? res.stdout : res.stderr.trim();
  }

  async mergeNoFf(
    root: string,
    branchName: string,
  ): Promise<{ merged: boolean; conflicts: string[]; output: string }> {
    const res = await this.run(root, ['merge', '--no-ff', '--no-edit', branchName]);
    if (res.exitCode === 0) {
      return { merged: true, conflicts: [], output: res.stdout.trim() };
    }
    const confRes = await this.run(root, ['diff', '--name-only', '--diff-filter=U']);
    const conflicts = confRes.stdout
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    await this.run(root, ['merge', '--abort']).catch(() => undefined);
    return {
      merged: false,
      conflicts,
      output: (res.stdout + res.stderr).trim(),
    };
  }

  async deleteBranch(root: string, branchName: string, force = false): Promise<void> {
    const res = await this.run(root, ['branch', force ? '-D' : '-d', branchName]);
    if (res.exitCode !== 0) {
      throw new CoreError('TOOL_FAILED', res.stderr.trim() || 'git branch delete failed');
    }
  }

  async worktreePrune(root: string): Promise<void> {
    await this.run(root, ['worktree', 'prune']);
  }

  async worktreeList(root: string): Promise<string[]> {
    const res = await this.run(root, ['worktree', 'list', '--porcelain']);
    if (res.exitCode !== 0) {
      return [];
    }
    return res.stdout
      .split(/\r?\n/)
      .filter((l) => l.startsWith('worktree '))
      .map((l) => l.slice('worktree '.length).trim());
  }
}
