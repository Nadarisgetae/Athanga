import { existsSync, realpathSync } from 'node:fs';
import { resolve, win32 } from 'node:path';
import { newId } from '@athanga/shared';
import { spawnManaged, type ManagedProcess, type ProcessRunResult } from '@athanga/shared/process';
import { CoreError } from '../router.js';
import { SafeFileAccess } from './files.js';
import type { Environment, ExecOptions, FileAccess, ShellOptions } from './types.js';

/** Official verified Docker Hub image tag (Node 26 LTS slim; never `:latest`). */
export const DEFAULT_DOCKER_IMAGE = 'node:26.0.0-bookworm-slim';
export const DOCKER_IMAGE_SETTINGS_KEY = 'env.docker.image';
export const DOCKER_MANAGED_LABEL = 'athanga.managed=1';

export interface DockerCheckResult {
  available: boolean;
  version?: string | undefined;
  error?: string | undefined;
}

export interface DockerCommandRunner {
  run(
    args: readonly string[],
    opts?: { timeoutMs?: number | undefined; signal?: AbortSignal | undefined },
  ): Promise<ProcessRunResult>;
  spawn(
    args: readonly string[],
    opts?: { timeoutMs?: number | undefined; signal?: AbortSignal | undefined },
  ): ManagedProcess;
}

/** Default real Docker CLI runner backed by `ProcessManager` (`F-03`, `shell: false`). */
export function createCliDockerRunner(dockerBinary = 'docker'): DockerCommandRunner {
  return {
    run: (args, opts) =>
      spawnManaged(dockerBinary, args, {
        timeoutMs: opts?.timeoutMs ?? 60_000,
        signal: opts?.signal,
        shell: false,
      }).done,
    spawn: (args, opts) =>
      spawnManaged(dockerBinary, args, {
        timeoutMs: opts?.timeoutMs ?? 120_000,
        signal: opts?.signal,
        shell: false,
      }),
  };
}

/**
 * Rejects `:latest` and untagged Docker images (Condition #4).
 * Requires either an explicit version tag (`repo:1.2.3`) or an immutable digest (`repo@sha256:...`).
 */
export function validateDockerImage(image: string): string {
  const trimmed = image.trim();
  if (!trimmed || /\s/.test(trimmed)) {
    throw new CoreError('INVALID_PARAMS', `Invalid Docker image reference: "${image}".`);
  }
  if (/@sha256:[a-f0-9]{64}$/i.test(trimmed)) {
    return trimmed;
  }
  const lastSlash = trimmed.lastIndexOf('/');
  const lastColon = trimmed.lastIndexOf(':');
  if (lastColon <= lastSlash) {
    throw new CoreError(
      'INVALID_PARAMS',
      `Docker image "${trimmed}" must pin an exact version tag or @sha256 digest (never untagged).`,
    );
  }
  const tag = trimmed.slice(lastColon + 1);
  if (!tag || tag.toLowerCase() === 'latest') {
    throw new CoreError(
      'INVALID_PARAMS',
      `Docker image "${trimmed}" cannot use ":latest". Pin an exact version tag or @sha256 digest.`,
    );
  }
  return trimmed;
}

/**
 * Validates and normalizes a host mount path for Docker (`shell: false`).
 * Refuses missing paths, control chars, newlines, and unexpected colons on Windows.
 */
export function validateMountPath(hostPath: string): string {
  if (!hostPath || /[\r\n\0]/.test(hostPath)) {
    throw new CoreError('INVALID_PARAMS', 'Invalid Docker mount path.');
  }
  const abs = resolve(hostPath);
  if (!existsSync(abs)) {
    throw new CoreError('NOT_FOUND', `Docker mount path not found: ${hostPath}`);
  }
  const real = realpathSync(abs);
  if (process.platform === 'win32') {
    const normalized = win32.normalize(real);
    // Reject extra colons outside drive prefix (e.g. NTFS alternate data streams).
    if (!/^[A-Za-z]:\\/.test(normalized) || normalized.slice(2).includes(':')) {
      throw new CoreError('INVALID_PARAMS', `Invalid Windows Docker mount path: ${hostPath}`);
    }
    return normalized;
  }
  return real;
}

export interface DockerRunArgsOptions {
  containerName: string;
  image: string;
  mountPath: string;
  projectId: string;
  envId: string;
  command: string;
  networkEnabled?: boolean | undefined;
  memoryLimit?: string | undefined;
  cpus?: string | undefined;
  pidsLimit?: number | undefined;
}

/**
 * Pure builder producing hardened `docker run` arguments (Conditions #3, #4, #5).
 * Mounts ONLY the isolated project copy at `/workspace` — NO home folder, NO keys, NO Docker socket.
 */
export function buildDockerRunArgs(opts: DockerRunArgsOptions): string[] {
  const safeImage = validateDockerImage(opts.image);
  const safeMount = validateMountPath(opts.mountPath);
  return [
    'run',
    '--rm',
    '--name',
    opts.containerName,
    '--label',
    DOCKER_MANAGED_LABEL,
    '--label',
    `athanga.projectId=${opts.projectId}`,
    '--label',
    `athanga.envId=${opts.envId}`,
    '--cap-drop=ALL',
    '--security-opt=no-new-privileges',
    '--user=1000:1000',
    `--pids-limit=${opts.pidsLimit ?? 256}`,
    `--memory=${opts.memoryLimit ?? '2g'}`,
    `--cpus=${opts.cpus ?? '2'}`,
    '--read-only',
    '--tmpfs',
    '/tmp:rw,noexec,nosuid,size=256m',
    `--network=${opts.networkEnabled ? 'bridge' : 'none'}`,
    '-v',
    `${safeMount}:/workspace:rw`,
    '-w',
    '/workspace',
    safeImage,
    'sh',
    '-c',
    opts.command,
  ];
}

export interface DockerApprovalHook {
  askNetwork(projectId: string, reason: string): Promise<boolean>;
  askImagePull(projectId: string, image: string): Promise<boolean>;
}

/**
 * Docker backend (`M13-B`, WP-16).
 * NOTE: Verified via fake runner until Docker Desktop (WSL2) is installed locally.
 */
export class DockerBackend {
  private lastCheck: DockerCheckResult | null = null;
  private pendingCheck: Promise<DockerCheckResult> | null = null;

  constructor(private readonly runner: DockerCommandRunner = createCliDockerRunner()) {}

  async check(force = false): Promise<DockerCheckResult> {
    if (this.lastCheck && !force) {
      return this.lastCheck;
    }
    if (this.pendingCheck && !force) {
      return this.pendingCheck;
    }
    const runProbe = (async (): Promise<DockerCheckResult> => {
      try {
        const res = await this.runner.run(['version', '--format', '{{.Server.Version}}'], {
          timeoutMs: 5_000,
        });
        if (res.exitCode === 0 && res.stdout.trim()) {
          this.lastCheck = { available: true, version: res.stdout.trim() };
        } else {
          this.lastCheck = {
            available: false,
            error:
              res.stderr.trim() ||
              'Docker daemon is not running. Start Docker Desktop (with WSL2 on Windows) or use a git worktree.',
          };
        }
      } catch {
        this.lastCheck = {
          available: false,
          error:
            'Docker is not installed. Install Docker Desktop (with WSL2 on Windows) or use a git worktree instead.',
        };
      } finally {
        this.pendingCheck = null;
      }
      return this.lastCheck;
    })();
    this.pendingCheck = runProbe;
    return runProbe;
  }

  /** Kills a running container explicitly by name (Condition #3). */
  async killContainer(containerName: string): Promise<void> {
    try {
      await this.runner.run(['kill', containerName], { timeoutMs: 10_000 });
    } catch {
      // Container may already have exited via --rm.
    }
  }

  /** Cleans leftover containers carrying `athanga.managed=1` on startup (Condition #3). */
  async cleanupLeftoverContainers(): Promise<string[]> {
    const chk = await this.check();
    if (!chk.available) {
      return [];
    }
    const listRes = await this.runner.run(
      ['ps', '-a', '--filter', `label=${DOCKER_MANAGED_LABEL}`, '--format', '{{.Names}}'],
      { timeoutMs: 10_000 },
    );
    if (listRes.exitCode !== 0) {
      return [];
    }
    const names = listRes.stdout
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    for (const name of names) {
      await this.runner.run(['rm', '-f', name], { timeoutMs: 10_000 }).catch(() => undefined);
    }
    return names;
  }

  /** Ensures pinned image exists locally; requests M12 approval before pulling (Condition #4). */
  async ensureImage(
    projectId: string,
    image: string,
    approvalHook?: DockerApprovalHook,
  ): Promise<void> {
    const safeImage = validateDockerImage(image);
    const inspect = await this.runner.run(['image', 'inspect', safeImage], { timeoutMs: 10_000 });
    if (inspect.exitCode === 0) {
      return;
    }
    if (approvalHook) {
      const ok = await approvalHook.askImagePull(projectId, safeImage);
      if (!ok) {
        throw new CoreError('PERMISSION_DENIED', `Image pull denied for "${safeImage}".`);
      }
    }
    const pull = await this.runner.run(['pull', safeImage], { timeoutMs: 300_000 });
    if (pull.exitCode !== 0) {
      throw new CoreError(
        'ENV_UNAVAILABLE',
        `Failed to pull Docker image "${safeImage}": ${pull.stderr.trim()}`,
      );
    }
  }

  getRunner(): DockerCommandRunner {
    return this.runner;
  }
}

export interface DockerEnvironmentOptions {
  projectId: string;
  envId: string;
  /** Isolated worktree path (git) or clean workspace copy (non-git). NEVER the real project root. */
  mountRoot: string;
  image?: string | undefined;
  networkEnabled?: boolean | undefined;
  backend: DockerBackend;
  diffFn: () => Promise<string>;
}

/**
 * Isolated Docker execution environment implementing `Environment` (`M13-B`, WP-16).
 */
export class DockerEnvironment implements Environment {
  readonly kind = 'docker' as const;
  readonly root: string;
  readonly files: FileAccess;
  private readonly image: string;
  private readonly networkEnabled: boolean;
  private readonly activeContainers = new Set<string>();

  constructor(private readonly opts: DockerEnvironmentOptions) {
    this.root = validateMountPath(opts.mountRoot);
    this.files = new SafeFileAccess(this.root);
    this.image = validateDockerImage(opts.image ?? DEFAULT_DOCKER_IMAGE);
    this.networkEnabled = Boolean(opts.networkEnabled);
  }

  /** Builds `docker exec -it` arguments for interactive shells (`WP-21`). */
  buildExecShellArgs(containerName: string): string[] {
    return ['exec', '-it', containerName, 'sh'];
  }

  exec(command: string, args?: readonly string[], opts?: ExecOptions): ManagedProcess {
    const containerName = `athanga-run-${newId().slice(0, 8)}`;
    const fullCmd = args && args.length > 0 ? `${command} ${args.join(' ')}` : command;
    const dockerArgs = buildDockerRunArgs({
      containerName,
      image: this.image,
      mountPath: this.root,
      projectId: this.opts.projectId,
      envId: this.opts.envId,
      command: fullCmd,
      networkEnabled: this.networkEnabled,
    });

    this.activeContainers.add(containerName);
    const proc = this.opts.backend.getRunner().spawn(dockerArgs, {
      timeoutMs: opts?.timeoutMs,
      signal: opts?.signal,
    });

    const onAbort = () => {
      void this.opts.backend.killContainer(containerName);
    };
    opts?.signal?.addEventListener('abort', onAbort, { once: true });

    const done = proc.done.finally(() => {
      opts?.signal?.removeEventListener('abort', onAbort);
      this.activeContainers.delete(containerName);
    });

    return {
      ...proc,
      done,
      kill: () => {
        void this.opts.backend.killContainer(containerName);
        return proc.kill();
      },
    };
  }

  execAndWait(
    command: string,
    args?: readonly string[],
    opts?: ExecOptions,
  ): Promise<ProcessRunResult> {
    return this.exec(command, args, opts).done;
  }

  async diff(): Promise<string> {
    return this.opts.diffFn();
  }

  async openShell(_opts?: ShellOptions): Promise<never> {
    throw new CoreError('ENV_UNAVAILABLE', 'Interactive Docker shell requires node-pty (WP-21).');
  }

  async dispose(): Promise<void> {
    const names = [...this.activeContainers];
    this.activeContainers.clear();
    await Promise.allSettled(names.map((n) => this.opts.backend.killContainer(n)));
  }
}
