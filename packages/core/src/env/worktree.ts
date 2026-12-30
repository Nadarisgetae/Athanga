import { copyFileSync, existsSync, mkdirSync, readdirSync, rmSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { newId } from '@athanga/shared';
import type { ManagedProcess, ProcessRunResult } from '@athanga/shared/process';
import { DirectEnvironment } from './direct.js';
import type { GitService } from './git.js';
import type { WorktreeRecord, WorktreesRepo } from './repositories.js';
import type { Environment, ExecOptions, FileAccess, ShellOptions } from './types.js';
import { CoreError } from '../router.js';

export interface WorktreeMergeResult {
  merged: boolean;
  targetBranch: string;
  conflicts: string[];
  message: string;
}

/**
 * Isolated git worktree environment (`M13-B`, WP-16).
 * Shares the same `Environment` interface as Direct and Docker.
 */
export class WorktreeEnvironment implements Environment {
  readonly kind = 'worktree' as const;
  readonly root: string;
  readonly files: FileAccess;
  private readonly inner: DirectEnvironment;

  constructor(
    readonly record: WorktreeRecord,
    private readonly git: GitService,
  ) {
    this.root = record.rootPath;
    this.inner = new DirectEnvironment(this.root, git);
    this.files = this.inner.files;
  }

  exec(command: string, args?: readonly string[], opts?: ExecOptions): ManagedProcess {
    return this.inner.exec(command, args, opts);
  }

  execAndWait(
    command: string,
    args?: readonly string[],
    opts?: ExecOptions,
  ): Promise<ProcessRunResult> {
    return this.inner.execAndWait(command, args, opts);
  }

  async diff(): Promise<string> {
    return this.git.diffBetween(this.root, this.record.baseBranch);
  }

  async openShell(_opts?: ShellOptions): Promise<never> {
    throw new CoreError('ENV_UNAVAILABLE', 'Interactive shell requires node-pty (WP-21).');
  }

  async dispose(): Promise<void> {
    await this.inner.dispose();
  }
}

export interface WorktreeCreateOptions {
  projectId: string;
  projectRoot: string;
  label?: string | undefined;
  includeUncommitted?: boolean | undefined;
  includeIgnored?: boolean | undefined;
}

/**
 * Manages isolated git worktrees under `<dataDir>/worktrees/<projectId>/<id>/` (`F-04`, `F-36`).
 * - Refuses non-git folders (`ENV_UNAVAILABLE`) and empty repos with no commits (`INVALID_PARAMS`).
 * - Never merges automatically; merge refuses on dirty target folders and reports conflicts cleanly.
 * - Excludes uncommitted and ignored files by default (opt-in flags per Q2).
 */
export class WorktreeManager {
  private readonly worktreesRoot: string;

  constructor(
    private readonly dataDir: string,
    private readonly git: GitService,
    private readonly repo: WorktreesRepo,
  ) {
    this.worktreesRoot = join(dataDir, 'worktrees');
    mkdirSync(this.worktreesRoot, { recursive: true });
  }

  async create(opts: WorktreeCreateOptions): Promise<WorktreeEnvironment> {
    const projectRoot = resolve(opts.projectRoot);
    if (!(await this.git.isGitRepo(projectRoot))) {
      throw new CoreError(
        'ENV_UNAVAILABLE',
        'Folder is not a Git repository. Initialize Git first or use Snapshots / Docker workspace copy.',
      );
    }
    if (!(await this.git.hasCommits(projectRoot))) {
      throw new CoreError(
        'INVALID_PARAMS',
        'Repository has no commits yet. Create an initial commit before creating a worktree.',
      );
    }

    const baseBranch = await this.git.currentBranch(projectRoot);
    const id = newId();
    const shortId = id.slice(0, 8);
    const branchName = `athanga/${shortId}`;
    const wtPath = join(this.worktreesRoot, opts.projectId, shortId);
    mkdirSync(join(wtPath, '..'), { recursive: true });

    await this.git.worktreeAdd(projectRoot, wtPath, branchName);

    // Optional copy of uncommitted tracked/untracked files (OFF by default per Q2).
    if (opts.includeUncommitted) {
      const status = await this.git.status(projectRoot);
      for (const entry of status.entries) {
        const src = join(projectRoot, entry.path);
        const dst = join(wtPath, entry.path);
        if (existsSync(src)) {
          mkdirSync(join(dst, '..'), { recursive: true });
          copyFileSync(src, dst);
        }
      }
    }

    // Optional copy of ignored files (OFF by default per Q2).
    if (opts.includeIgnored) {
      const ignored = await this.git.listIgnoredFiles(projectRoot);
      for (const rel of ignored) {
        const src = join(projectRoot, rel);
        const dst = join(wtPath, rel);
        if (existsSync(src)) {
          mkdirSync(join(dst, '..'), { recursive: true });
          copyFileSync(src, dst);
        }
      }
    }

    const record = this.repo.create({
      id,
      projectId: opts.projectId,
      label: opts.label ?? null,
      branchName,
      baseBranch,
      rootPath: wtPath,
      includeUncommitted: opts.includeUncommitted,
      includeIgnored: opts.includeIgnored,
    });
    return new WorktreeEnvironment(record, this.git);
  }

  get(id: string): WorktreeRecord | null {
    return this.repo.getById(id);
  }

  list(projectId: string): WorktreeRecord[] {
    return this.repo.listByProject(projectId);
  }

  async diff(projectRoot: string, worktreeId: string): Promise<string> {
    const rec = this.repo.getById(worktreeId);
    if (!rec) {
      throw new CoreError('NOT_FOUND', `Worktree not found: ${worktreeId}`);
    }
    if (!existsSync(rec.rootPath)) {
      throw new CoreError('NOT_FOUND', `Worktree folder is missing: ${rec.rootPath}`);
    }
    return this.git.diffBetween(rec.rootPath, rec.baseBranch, projectRoot);
  }

  /**
   * Explicit screen-only merge into `rec.baseBranch`.
   * - Refuses if the target project folder has uncommitted changes (Condition #11).
   * - Commits pending edits on the worktree branch first if dirty inside the worktree.
   * - Reports conflicting files cleanly and NEVER auto-resolves.
   */
  async merge(projectRoot: string, worktreeId: string): Promise<WorktreeMergeResult> {
    const rec = this.repo.getById(worktreeId);
    if (!rec) {
      throw new CoreError('NOT_FOUND', `Worktree not found: ${worktreeId}`);
    }
    if (rec.status !== 'active' || !existsSync(rec.rootPath)) {
      throw new CoreError('INVALID_PARAMS', `Worktree "${worktreeId}" is not active.`);
    }

    const targetClean = await this.git.isClean(projectRoot);
    if (!targetClean) {
      throw new CoreError(
        'INVALID_PARAMS',
        `Target project folder has uncommitted changes. Commit or stash changes on "${rec.baseBranch}" before merging.`,
      );
    }

    const currentTargetBranch = await this.git.currentBranch(projectRoot);
    if (currentTargetBranch !== rec.baseBranch) {
      throw new CoreError(
        'INVALID_PARAMS',
        `Target repository is on branch "${currentTargetBranch}", expected "${rec.baseBranch}". Switch back to "${rec.baseBranch}" before merging.`,
      );
    }

    // Ensure worktree changes are committed on its own branch before merging.
    if (!(await this.git.isClean(rec.rootPath))) {
      await this.git.add(rec.rootPath, ['.']);
      await this.git.commit(rec.rootPath, `athanga worktree: ${rec.label ?? rec.branchName}`);
    }

    const mergeRes = await this.git.mergeNoFf(projectRoot, rec.branchName);
    if (!mergeRes.merged) {
      return {
        merged: false,
        targetBranch: rec.baseBranch,
        conflicts: mergeRes.conflicts,
        message: `Merge conflict(s) in ${mergeRes.conflicts.join(', ')}. Merge was aborted — resolve manually; Athanga never auto-resolves conflicts.`,
      };
    }

    this.repo.updateStatus(rec.id, 'merged');
    return {
      merged: true,
      targetBranch: rec.baseBranch,
      conflicts: [],
      message: `Merged "${rec.branchName}" into "${rec.baseBranch}".`,
    };
  }

  /** Removes the worktree directory, prunes git metadata, deletes its branch, and marks discarded. */
  async discard(projectRoot: string, worktreeId: string): Promise<boolean> {
    const rec = this.repo.getById(worktreeId);
    if (!rec) {
      return false;
    }
    if (existsSync(rec.rootPath)) {
      try {
        await this.git.worktreeRemove(projectRoot, rec.rootPath, true);
      } catch {
        rmSync(rec.rootPath, { recursive: true, force: true });
      }
    }
    await this.git.worktreePrune(projectRoot).catch(() => undefined);
    await this.git.deleteBranch(projectRoot, rec.branchName, true).catch(() => undefined);
    this.repo.updateStatus(rec.id, 'discarded');
    return true;
  }

  /**
   * Startup leftover check (Condition #10).
   * Marks DB rows whose directories vanished as `'missing'`, and reports orphaned folders on disk
   * without silently deleting user files.
   */
  checkLeftoversOnStartup(): { missingIds: string[]; orphanDirs: string[] } {
    const missingIds: string[] = [];
    const knownPaths = new Set<string>();
    for (const rec of this.repo.listAll()) {
      knownPaths.add(resolve(rec.rootPath).toLowerCase());
      if (rec.status === 'active' && !existsSync(rec.rootPath)) {
        this.repo.updateStatus(rec.id, 'missing');
        missingIds.push(rec.id);
      }
    }

    const orphanDirs: string[] = [];
    if (existsSync(this.worktreesRoot)) {
      for (const projEntry of readdirSync(this.worktreesRoot)) {
        const projDir = join(this.worktreesRoot, projEntry);
        try {
          for (const wtEntry of readdirSync(projDir)) {
            const wtDir = join(projDir, wtEntry);
            if (!knownPaths.has(resolve(wtDir).toLowerCase())) {
              orphanDirs.push(wtDir);
            }
          }
        } catch {
          // Ignore non-directory entries.
        }
      }
    }

    // Track orphaned paths cleanly relative to worktrees root when logging.
    void relative;
    return { missingIds, orphanDirs };
  }
}
