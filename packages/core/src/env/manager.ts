import { existsSync, realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import type { ProjectsLookupRepo } from '../db/repositories.js';
import { CoreError } from '../router.js';
import { DirectEnvironment } from './direct.js';
import { DockerBackend } from './docker.js';
import { GitService } from './git.js';
import { selectEnvironmentPolicy, type PolicyDecision, type PolicyTaskKind } from './policy.js';
import type { SnapshotService } from './snapshot.js';
import type { Environment, EnvironmentKind, EnvironmentPolicy } from './types.js';
import { FileWatcherService } from './watcher.js';
import type { WorktreeManager } from './worktree.js';

function normPath(p: string): string {
  const abs = resolve(p);
  return process.platform === 'win32' ? abs.toLowerCase() : abs;
}

/** Policy stub returning `direct` by default when no WP-16 context is supplied. */
export class DefaultDirectPolicy implements EnvironmentPolicy {
  selectKind(_context: { root: string; trusted?: boolean | undefined }): EnvironmentKind {
    return 'direct';
  }
}

export interface EnvManagerOptions {
  readonly git?: GitService | undefined;
  readonly watcher?: FileWatcherService | undefined;
  readonly policy?: EnvironmentPolicy | undefined;
  readonly projects?: ProjectsLookupRepo | undefined;
  readonly worktrees?: WorktreeManager | undefined;
  readonly snapshots?: SnapshotService | undefined;
  readonly docker?: DockerBackend | undefined;
  /** Returns granted folder paths from Main `ControlChannel` and `projects` table (F-02). */
  readonly isFolderGranted: (folderPath: string) => boolean;
}

/**
 * Creates and caches `Environment` instances after checking folder grants (F-02).
 * Owns the single `GitService` (F-04), `FileWatcherService` (F-29), and WP-16 backends.
 */
export class EnvManager {
  readonly git: GitService;
  readonly watcher: FileWatcherService;
  readonly policy: EnvironmentPolicy;
  readonly docker: DockerBackend;
  readonly worktrees: WorktreeManager | null;
  readonly snapshots: SnapshotService | null;
  readonly projects: ProjectsLookupRepo | null;

  private readonly isFolderGranted: (folderPath: string) => boolean;
  private readonly environments = new Map<string, Environment>();

  constructor(options: EnvManagerOptions) {
    this.git = options.git ?? new GitService();
    this.watcher = options.watcher ?? new FileWatcherService();
    this.policy = options.policy ?? new DefaultDirectPolicy();
    this.docker = options.docker ?? new DockerBackend();
    this.worktrees = options.worktrees ?? null;
    this.snapshots = options.snapshots ?? null;
    this.projects = options.projects ?? null;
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

  /** Resolves a `projectId` strictly from SQLite (WP-16 Condition #12: never accepts raw paths). */
  requireProject(projectId: string): {
    id: string;
    name: string;
    path: string;
    trust: 'untrusted' | 'trusted';
  } {
    if (!this.projects) {
      throw new CoreError('ENV_UNAVAILABLE', 'Projects repository is not initialized.');
    }
    const proj = this.projects.getById(projectId);
    if (!proj) {
      throw new CoreError('NOT_FOUND', `Project not found: ${projectId}`);
    }
    return proj;
  }

  requireWorktrees(): WorktreeManager {
    if (!this.worktrees) {
      throw new CoreError('ENV_UNAVAILABLE', 'Worktree manager is not initialized.');
    }
    return this.worktrees;
  }

  requireSnapshots(): SnapshotService {
    if (!this.snapshots) {
      throw new CoreError('ENV_UNAVAILABLE', 'Snapshot service is not initialized.');
    }
    return this.snapshots;
  }

  async selectPolicy(input: {
    projectId: string;
    taskKind: PolicyTaskKind;
    unattended?: boolean | undefined;
    override?: EnvironmentKind | undefined;
    dockerAvailable?: boolean | undefined;
  }): Promise<PolicyDecision> {
    const project = this.requireProject(input.projectId);
    const isGitRepo = await this.git.isGitRepo(project.path);
    const dockerAvailable =
      input.dockerAvailable !== undefined
        ? input.dockerAvailable
        : (await this.docker.check()).available;
    return selectEnvironmentPolicy({
      taskKind: input.taskKind,
      isGitRepo,
      trusted: project.trust === 'trusted',
      unattended: input.unattended,
      override: input.override,
      dockerAvailable,
    });
  }

  /** Returns all worktrees and snapshot disk usage owned by `projectId` (F-36). */
  cleanupSummary(projectId: string): {
    projectId: string;
    worktrees: Array<{ id: string; branchName: string; rootPath: string; status: string }>;
    snapshotCount: number;
    snapshotDiskUseBytes: number;
  } {
    const worktrees = this.worktrees
      ? this.worktrees.list(projectId).map((w) => ({
          id: w.id,
          branchName: w.branchName,
          rootPath: w.rootPath,
          status: w.status,
        }))
      : [];
    const snapInfo = this.snapshots
      ? this.snapshots.list(projectId)
      : { snapshots: [], diskUseBytes: 0 };
    return {
      projectId,
      worktrees,
      snapshotCount: snapInfo.snapshots.length,
      snapshotDiskUseBytes: snapInfo.diskUseBytes,
    };
  }

  async runStartupLeftoverChecks(): Promise<{
    missingWorktreeIds: string[];
    orphanWorktreeDirs: string[];
    cleanedContainers: string[];
  }> {
    const wt = this.worktrees?.checkLeftoversOnStartup() ?? { missingIds: [], orphanDirs: [] };
    const cleanedContainers = await this.docker.cleanupLeftoverContainers().catch(() => []);
    return {
      missingWorktreeIds: wt.missingIds,
      orphanWorktreeDirs: wt.orphanDirs,
      cleanedContainers,
    };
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
