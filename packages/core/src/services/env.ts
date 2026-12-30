import { z } from 'zod';
import type { EnvManager } from '../env/manager.js';
import type { EventBus } from '../event-bus.js';
import { CoreError, defineMethod, type Router } from '../router.js';
import type { Service } from '../service.js';

export const envPolicyMethod = defineMethod('env.policy', {
  params: z.strictObject({ root: z.string().min(1) }),
  result: z.strictObject({ kind: z.enum(['direct', 'worktree', 'docker']) }),
});

export const envListFilesMethod = defineMethod('env.listFiles', {
  params: z.strictObject({
    root: z.string().min(1),
    dir: z.string().optional(),
    maxDepth: z.number().int().min(1).max(10).optional(),
  }),
  result: z.strictObject({
    entries: z.array(
      z.strictObject({
        name: z.string(),
        path: z.string(),
        kind: z.enum(['file', 'directory', 'symlink', 'other']),
        size: z.number(),
      }),
    ),
  }),
});

export const envReadFileMethod = defineMethod('env.readFile', {
  params: z.strictObject({
    root: z.string().min(1),
    path: z.string().min(1),
  }),
  result: z.strictObject({
    path: z.string(),
    content: z.string(),
    bytes: z.number(),
    truncated: z.boolean(),
    warning: z.string().optional(),
  }),
});

export const envWriteFileMethod = defineMethod('env.writeFile', {
  params: z.strictObject({
    root: z.string().min(1),
    path: z.string().min(1),
    content: z.string(),
  }),
  result: z.strictObject({
    path: z.string(),
    bytes: z.number(),
  }),
});

export const envStatMethod = defineMethod('env.stat', {
  params: z.strictObject({
    root: z.string().min(1),
    path: z.string().min(1),
  }),
  result: z.strictObject({
    path: z.string(),
    kind: z.enum(['file', 'directory', 'symlink', 'other']),
    size: z.number(),
    modifiedAt: z.string(),
  }),
});

export const envDeleteFileMethod = defineMethod('env.deleteFile', {
  params: z.strictObject({
    root: z.string().min(1),
    path: z.string().min(1),
  }),
  result: z.strictObject({ ok: z.literal(true) }),
});

export const envDiffMethod = defineMethod('env.diff', {
  params: z.strictObject({ root: z.string().min(1) }),
  result: z.strictObject({ diff: z.string() }),
});

export const gitCheckMethod = defineMethod('git.check', {
  params: z.strictObject({ force: z.boolean().optional() }),
  result: z.strictObject({
    available: z.boolean(),
    version: z.string().optional(),
    error: z.string().optional(),
  }),
});

export const gitStatusMethod = defineMethod('git.status', {
  params: z.strictObject({ root: z.string().min(1) }),
  result: z.strictObject({
    branch: z.string(),
    clean: z.boolean(),
    entries: z.array(z.strictObject({ status: z.string(), path: z.string() })),
  }),
});

export const gitDiffMethod = defineMethod('git.diff', {
  params: z.strictObject({
    root: z.string().min(1),
    staged: z.boolean().optional(),
    path: z.string().optional(),
  }),
  result: z.strictObject({ diff: z.string() }),
});

export const gitLogMethod = defineMethod('git.log', {
  params: z.strictObject({
    root: z.string().min(1),
    limit: z.number().int().min(1).max(200).optional(),
  }),
  result: z.strictObject({
    commits: z.array(
      z.strictObject({
        hash: z.string(),
        author: z.string(),
        date: z.string(),
        message: z.string(),
      }),
    ),
  }),
});

export const gitInitMethod = defineMethod('git.init', {
  params: z.strictObject({ root: z.string().min(1) }),
  result: z.strictObject({ ok: z.literal(true) }),
});

export const gitAddMethod = defineMethod('git.add', {
  params: z.strictObject({
    root: z.string().min(1),
    paths: z.array(z.string().min(1)),
  }),
  result: z.strictObject({ ok: z.literal(true) }),
});

export const gitCommitMethod = defineMethod('git.commit', {
  params: z.strictObject({
    root: z.string().min(1),
    message: z.string().min(1),
  }),
  result: z.strictObject({
    exitCode: z.number().nullable(),
    output: z.string(),
  }),
});

// --- WP-16 (M13-B): ALL new env.* methods take `projectId` ONLY (never a raw path!). ---

export const envPolicySelectMethod = defineMethod('env.selectPolicy', {
  params: z.strictObject({
    projectId: z.string().min(1),
    taskKind: z.enum(['small_edit', 'ide', 'agent']),
    unattended: z.boolean().optional(),
    override: z.enum(['direct', 'worktree', 'docker']).optional(),
    dockerAvailable: z.boolean().optional(),
  }),
  result: z.strictObject({
    kind: z.enum(['direct', 'worktree', 'docker']),
    available: z.boolean(),
    requiresConfirmation: z.boolean(),
    fallbackKind: z.enum(['direct', 'worktree', 'docker']).optional(),
    reason: z.string(),
    warning: z.string().optional(),
  }),
});

const worktreeRecordSchema = z.strictObject({
  id: z.string(),
  projectId: z.string(),
  label: z.string().nullable(),
  branchName: z.string(),
  baseBranch: z.string(),
  rootPath: z.string(),
  status: z.enum(['active', 'merged', 'discarded', 'missing']),
  includeUncommitted: z.boolean(),
  includeIgnored: z.boolean(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

export const envWorktreeCreateMethod = defineMethod('env.worktreeCreate', {
  params: z.strictObject({
    projectId: z.string().min(1),
    label: z.string().max(120).optional(),
    includeUncommitted: z.boolean().optional(),
    includeIgnored: z.boolean().optional(),
  }),
  result: z.strictObject({ worktree: worktreeRecordSchema }),
});

export const envWorktreeListMethod = defineMethod('env.worktreeList', {
  params: z.strictObject({ projectId: z.string().min(1) }),
  result: z.strictObject({ worktrees: z.array(worktreeRecordSchema) }),
});

export const envWorktreeDiffMethod = defineMethod('env.worktreeDiff', {
  params: z.strictObject({
    projectId: z.string().min(1),
    worktreeId: z.string().min(1),
  }),
  result: z.strictObject({ diff: z.string() }),
});

/** Screen-only action with explicit `confirm: true` (NOT registered in ToolRegistry). */
export const envWorktreeMergeMethod = defineMethod('env.worktreeMerge', {
  params: z.strictObject({
    projectId: z.string().min(1),
    worktreeId: z.string().min(1),
    confirm: z.literal(true),
  }),
  result: z.strictObject({
    merged: z.boolean(),
    targetBranch: z.string(),
    conflicts: z.array(z.string()),
    message: z.string(),
  }),
});

/** Screen-only action with explicit `confirm: true` (NOT registered in ToolRegistry). */
export const envWorktreeDiscardMethod = defineMethod('env.worktreeDiscard', {
  params: z.strictObject({
    projectId: z.string().min(1),
    worktreeId: z.string().min(1),
    confirm: z.literal(true),
  }),
  result: z.strictObject({ ok: z.boolean() }),
});

const snapshotRecordSchema = z.strictObject({
  id: z.string(),
  projectId: z.string(),
  envRoot: z.string(),
  storePath: z.string(),
  commitHash: z.string(),
  label: z.string().nullable(),
  kind: z.enum(['manual', 'step', 'pre_rollback', 'baseline']),
  fileCount: z.number(),
  totalBytes: z.number(),
  skippedCount: z.number(),
  createdAt: z.string(),
});

export const envSnapshotCreateMethod = defineMethod('env.snapshotCreate', {
  params: z.strictObject({
    projectId: z.string().min(1),
    worktreeId: z.string().min(1).optional(),
    label: z.string().max(200).optional(),
    kind: z.enum(['manual', 'step', 'pre_rollback', 'baseline']).optional(),
  }),
  result: z.strictObject({
    snapshot: snapshotRecordSchema,
    skippedLarge: z.array(z.string()),
    skippedSecrets: z.array(z.string()),
    totalCapReached: z.boolean(),
    notices: z.array(z.string()),
  }),
});

export const envSnapshotListMethod = defineMethod('env.snapshotList', {
  params: z.strictObject({
    projectId: z.string().min(1),
    worktreeId: z.string().min(1).optional(),
  }),
  result: z.strictObject({
    snapshots: z.array(snapshotRecordSchema),
    diskUseBytes: z.number(),
  }),
});

export const envSnapshotPreviewRollbackMethod = defineMethod('env.snapshotPreviewRollback', {
  params: z.strictObject({
    projectId: z.string().min(1),
    snapshotId: z.string().min(1),
  }),
  result: z.strictObject({
    snapshotId: z.string(),
    willOverwrite: z.array(z.string()),
    willDelete: z.array(z.string()),
    willRestore: z.array(z.string()),
    notices: z.array(z.string()),
    diskUseBytes: z.number(),
  }),
});

/** Screen-only action with explicit `confirm: true` (NOT registered in ToolRegistry). */
export const envSnapshotRollbackMethod = defineMethod('env.snapshotRollback', {
  params: z.strictObject({
    projectId: z.string().min(1),
    snapshotId: z.string().min(1),
    confirm: z.literal(true),
  }),
  result: z.strictObject({
    restoredSnapshotId: z.string(),
    preRollbackSnapshotId: z.string(),
    overwrittenCount: z.number(),
    deletedCount: z.number(),
    restoredCount: z.number(),
    notices: z.array(z.string()),
  }),
});

export const envDockerCheckMethod = defineMethod('env.dockerCheck', {
  params: z.strictObject({ force: z.boolean().optional() }),
  result: z.strictObject({
    available: z.boolean(),
    version: z.string().optional(),
    error: z.string().optional(),
  }),
});

export const envCleanupProjectMethod = defineMethod('env.cleanupProject', {
  params: z.strictObject({ projectId: z.string().min(1) }),
  result: z.strictObject({
    projectId: z.string(),
    worktrees: z.array(
      z.strictObject({
        id: z.string(),
        branchName: z.string(),
        rootPath: z.string(),
        status: z.string(),
      }),
    ),
    snapshotCount: z.number(),
    snapshotDiskUseBytes: z.number(),
  }),
});

/**
 * Exposes `env.*` and `git.*` RPC namespaces (owner `M13`, WP-10).
 * Every folder operation goes through `EnvManager` which enforces folder grants (F-02)
 * and `resolveInsideRoot` (F-32).
 */
export class EnvService implements Service {
  readonly name = 'env';
  private manager: EnvManager | null = null;

  attach(manager: EnvManager): void {
    this.manager = manager;
  }

  private requireManager(): EnvManager {
    if (!this.manager) {
      throw new CoreError('ENV_UNAVAILABLE', 'Environment manager is not initialized yet');
    }
    return this.manager;
  }

  register(router: Router, _bus: EventBus): void {
    router.register(envPolicyMethod, 'M13', (params) => ({
      kind: this.requireManager().policy.selectKind({ root: params.root }),
    }));

    router.register(envListFilesMethod, 'M13', (params) => ({
      entries: this.requireManager()
        .getEnvironment(params.root)
        .files.list(params.dir, { maxDepth: params.maxDepth }),
    }));

    router.register(envReadFileMethod, 'M13', (params) =>
      this.requireManager().getEnvironment(params.root).files.read(params.path),
    );

    router.register(envWriteFileMethod, 'M13', (params) =>
      this.requireManager().getEnvironment(params.root).files.write(params.path, params.content),
    );

    router.register(envStatMethod, 'M13', (params) =>
      this.requireManager().getEnvironment(params.root).files.stat(params.path),
    );

    router.register(envDeleteFileMethod, 'M13', (params) => {
      this.requireManager().getEnvironment(params.root).files.delete(params.path);
      return { ok: true as const };
    });

    router.register(envDiffMethod, 'M13', async (params) => ({
      diff: await this.requireManager().getEnvironment(params.root).diff(),
    }));

    router.register(gitCheckMethod, 'M13', (params) =>
      this.requireManager().git.check(params.force),
    );

    router.register(gitStatusMethod, 'M13', (params) => {
      const env = this.requireManager().getEnvironment(params.root);
      return this.requireManager().git.status(env.root);
    });

    router.register(gitDiffMethod, 'M13', (params) => {
      const env = this.requireManager().getEnvironment(params.root);
      return this.requireManager()
        .git.diff(env.root, { staged: params.staged, path: params.path })
        .then((diff) => ({ diff }));
    });

    router.register(gitLogMethod, 'M13', (params) => {
      const env = this.requireManager().getEnvironment(params.root);
      return this.requireManager()
        .git.log(env.root, params.limit)
        .then((commits) => ({ commits }));
    });

    router.register(gitInitMethod, 'M13', async (params) => {
      const env = this.requireManager().getEnvironment(params.root);
      await this.requireManager().git.init(env.root);
      return { ok: true as const };
    });

    router.register(gitAddMethod, 'M13', async (params) => {
      const env = this.requireManager().getEnvironment(params.root);
      await this.requireManager().git.add(env.root, params.paths);
      return { ok: true as const };
    });

    router.register(gitCommitMethod, 'M13', (params) => {
      const env = this.requireManager().getEnvironment(params.root);
      return this.requireManager().git.commit(env.root, params.message);
    });

    router.register(envPolicySelectMethod, 'M13', (params) =>
      this.requireManager().selectPolicy(params),
    );

    router.register(envWorktreeCreateMethod, 'M13', async (params) => {
      const mgr = this.requireManager();
      const proj = mgr.requireProject(params.projectId);
      const wtEnv = await mgr.requireWorktrees().create({
        projectId: proj.id,
        projectRoot: proj.path,
        label: params.label,
        includeUncommitted: params.includeUncommitted,
        includeIgnored: params.includeIgnored,
      });
      return { worktree: wtEnv.record };
    });

    router.register(envWorktreeListMethod, 'M13', (params) => ({
      worktrees: this.requireManager().requireWorktrees().list(params.projectId),
    }));

    router.register(envWorktreeDiffMethod, 'M13', async (params) => {
      const mgr = this.requireManager();
      const proj = mgr.requireProject(params.projectId);
      return { diff: await mgr.requireWorktrees().diff(proj.path, params.worktreeId) };
    });

    router.register(envWorktreeMergeMethod, 'M13', (params) => {
      const mgr = this.requireManager();
      const proj = mgr.requireProject(params.projectId);
      return mgr.requireWorktrees().merge(proj.path, params.worktreeId);
    });

    router.register(envWorktreeDiscardMethod, 'M13', async (params) => {
      const mgr = this.requireManager();
      const proj = mgr.requireProject(params.projectId);
      return { ok: await mgr.requireWorktrees().discard(proj.path, params.worktreeId) };
    });

    router.register(envSnapshotCreateMethod, 'M13', (params) => {
      const mgr = this.requireManager();
      const proj = mgr.requireProject(params.projectId);
      const envRoot = params.worktreeId
        ? mgr.requireWorktrees().get(params.worktreeId)?.rootPath
        : proj.path;
      if (!envRoot) {
        throw new CoreError('NOT_FOUND', `Worktree not found: ${params.worktreeId}`);
      }
      return mgr.requireSnapshots().create({
        projectId: proj.id,
        envRoot,
        label: params.label,
        kind: params.kind,
      });
    });

    router.register(envSnapshotListMethod, 'M13', (params) => {
      const mgr = this.requireManager();
      const proj = mgr.requireProject(params.projectId);
      const envRoot = params.worktreeId
        ? mgr.requireWorktrees().get(params.worktreeId)?.rootPath
        : proj.path;
      return mgr.requireSnapshots().list(proj.id, envRoot);
    });

    router.register(envSnapshotPreviewRollbackMethod, 'M13', (params) =>
      this.requireManager().requireSnapshots().previewRollback(params.snapshotId),
    );

    router.register(envSnapshotRollbackMethod, 'M13', (params) =>
      this.requireManager().requireSnapshots().rollback(params.snapshotId),
    );

    router.register(envDockerCheckMethod, 'M13', (params) =>
      this.requireManager().docker.check(params.force),
    );

    router.register(envCleanupProjectMethod, 'M13', (params) =>
      this.requireManager().cleanupSummary(params.projectId),
    );
  }

  async stop(): Promise<void> {
    await this.manager?.disposeAll();
  }
}
