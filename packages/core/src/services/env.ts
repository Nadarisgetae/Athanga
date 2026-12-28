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
  }

  async stop(): Promise<void> {
    await this.manager?.disposeAll();
  }
}
