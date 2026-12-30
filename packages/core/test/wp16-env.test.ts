import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Redactor, newId, type ProtocolMessage, type ResponseMessage } from '@athanga/shared';
import type { ManagedProcess, ProcessRunResult } from '@athanga/shared/process';
import { afterEach, describe, expect, it } from 'vitest';
import { openDatabase } from '../src/db/database.js';
import { runMigrations } from '../src/db/migrations.js';
import { SettingsRepo } from '../src/db/repositories.js';
import {
  DEFAULT_DOCKER_IMAGE,
  DockerBackend,
  DockerEnvironment,
  GitService,
  SNAPSHOT_MAX_FILE_BYTES,
  SnapshotService,
  SnapshotsRepo,
  WorktreeManager,
  WorktreesRepo,
  buildDockerRunArgs,
  selectEnvironmentPolicy,
  validateDockerImage,
  type DockerCommandRunner,
} from '../src/env/index.js';
import { CoreHost } from '../src/host.js';
import { AuditLogRepo, PermissionGuard, PermissionRulesRepo } from '../src/permissions/index.js';
import { createMemoryTransportPair } from '../src/transport.js';

const tempDirs: string[] = [];

function makeTempDir(prefix = 'athanga-wp16-'): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(d);
  return d;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const d = tempDirs.pop();
    if (d) rmSync(d, { recursive: true, force: true });
  }
});

async function initGitRepoWithCommit(repoDir: string): Promise<GitService> {
  const git = new GitService();
  await git.init(repoDir);
  await git.runWithEnv(repoDir, ['config', 'user.name', 'Test User'], {});
  await git.runWithEnv(repoDir, ['config', 'user.email', 'test@athanga.local'], {});
  await git.runWithEnv(repoDir, ['config', 'core.autocrlf', 'false'], {});
  writeFileSync(join(repoDir, 'app.txt'), 'line1\r\nline2\r\n');
  writeFileSync(join(repoDir, '.gitignore'), 'ignored.log\n');
  await git.add(repoDir, ['app.txt', '.gitignore']);
  await git.commit(repoDir, 'initial commit');
  return git;
}

function makeFakeDockerRunner(options: {
  available?: boolean;
  imagePresent?: boolean;
  leftovers?: string[];
}) {
  const calls: string[][] = [];
  let onKill: ((name: string) => void) | null = null;
  const run = async (args: readonly string[]): Promise<ProcessRunResult> => {
    calls.push([...args]);
    if (args[0] === 'version') {
      return options.available === false
        ? { exitCode: 1, stdout: '', stderr: 'not running', timedOut: false, aborted: false }
        : { exitCode: 0, stdout: '27.0.0\n', stderr: '', timedOut: false, aborted: false };
    }
    if (args[0] === 'ps') {
      return {
        exitCode: 0,
        stdout: (options.leftovers ?? []).join('\n'),
        stderr: '',
        timedOut: false,
        aborted: false,
      };
    }
    if (args[0] === 'image' && args[1] === 'inspect') {
      return {
        exitCode: options.imagePresent === false ? 1 : 0,
        stdout: '',
        stderr: '',
        timedOut: false,
        aborted: false,
      };
    }
    if (args[0] === 'kill' && args[1]) {
      onKill?.(args[1]);
    }
    return { exitCode: 0, stdout: '', stderr: '', timedOut: false, aborted: false };
  };
  const runner: DockerCommandRunner = {
    run,
    spawn(args): ManagedProcess {
      calls.push([...args]);
      const nameIdx = args.indexOf('--name');
      const containerName = nameIdx !== -1 ? (args[nameIdx + 1] ?? '') : '';
      let resolveDone!: (r: ProcessRunResult) => void;
      const done = new Promise<ProcessRunResult>((res) => {
        resolveDone = res;
      });
      onKill = (killed) => {
        if (killed === containerName) {
          resolveDone({
            exitCode: 137,
            stdout: '',
            stderr: '',
            timedOut: false,
            aborted: true,
          });
        }
      };
      return {
        pid: 12345,
        done,
        kill: async () => {
          resolveDone({
            exitCode: 137,
            stdout: '',
            stderr: '',
            timedOut: false,
            aborted: true,
          });
        },
      };
    },
  };
  return { runner, calls };
}

describe('WP-16 · M13-B Environments: worktrees, snapshots, Docker, policy', () => {
  it('preserves project .git unchanged, restores CRLF/binary/spaces byte-exact, skips ignored/heavy/secret/large files, and creates undoable pre-rollback snapshot', async () => {
    const dataDir = makeTempDir('athanga-snap-data-');
    const repoDir = makeTempDir('athanga-snap-repo-');
    const git = await initGitRepoWithCommit(repoDir);
    const opened = openDatabase(dataDir);
    try {
      runMigrations(opened.db, opened.backupsDir);
      const snapSvc = new SnapshotService(dataDir, git, new SnapshotsRepo(opened.db));

      const headBefore = (await git.runWithEnv(repoDir, ['rev-parse', 'HEAD'], {})).stdout.trim();

      // Add CRLF, binary, space filename, ignored, heavy dir, secret, and large file.
      const crlfBytes = Buffer.from('alpha\r\nbeta\r\ngamma\r\n', 'utf8');
      const binBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0xff]);
      writeFileSync(join(repoDir, 'crlf file.txt'), crlfBytes);
      writeFileSync(join(repoDir, 'img data.bin'), binBytes);
      writeFileSync(join(repoDir, 'ignored.log'), 'do not save');
      mkdirSync(join(repoDir, 'node_modules', 'pkg'), { recursive: true });
      writeFileSync(join(repoDir, 'node_modules', 'pkg', 'index.js'), 'heavy');
      writeFileSync(join(repoDir, '.env'), 'SECRET=123');
      writeFileSync(join(repoDir, '.npmrc'), '//token=abc');
      writeFileSync(join(repoDir, 'big.bin'), Buffer.alloc(SNAPSHOT_MAX_FILE_BYTES + 10));

      const statusBefore = (await git.status(repoDir)).entries;

      const created = await snapSvc.create({
        projectId: 'p1',
        envRoot: repoDir,
        label: 'baseline',
      });
      expect(created.skippedSecrets).toEqual(expect.arrayContaining(['.env', '.npmrc']));
      expect(created.skippedLarge).toEqual(['big.bin']);
      expect(created.notices.some((n) => /large/i.test(n))).toBe(true);

      // Project's own git MUST be completely unchanged!
      const headAfter = (await git.runWithEnv(repoDir, ['rev-parse', 'HEAD'], {})).stdout.trim();
      expect(headAfter).toBe(headBefore);
      expect((await git.status(repoDir)).entries).toEqual(statusBefore);

      // Edit CRLF file, delete binary file, create new file.
      writeFileSync(join(repoDir, 'crlf file.txt'), 'changed\n');
      rmSync(join(repoDir, 'img data.bin'));
      writeFileSync(join(repoDir, 'new-file.txt'), 'created after snapshot');

      const preview = await snapSvc.previewRollback(created.snapshot.id);
      expect(preview.willOverwrite).toEqual(['crlf file.txt']);
      expect(preview.willRestore).toEqual(['img data.bin']);
      expect(preview.willDelete).toEqual(['new-file.txt']);
      expect(preview.diskUseBytes).toBeGreaterThan(0);
      expect(preview.notices.some((n) => /ignored/i.test(n))).toBe(true);

      const rolled = await snapSvc.rollback(created.snapshot.id);
      expect(rolled.preRollbackSnapshotId).toBeTruthy();

      // Byte-exact verification!
      expect(readFileSync(join(repoDir, 'crlf file.txt')).equals(crlfBytes)).toBe(true);
      expect(readFileSync(join(repoDir, 'img data.bin')).equals(binBytes)).toBe(true);
      expect(existsSync(join(repoDir, 'new-file.txt'))).toBe(false);
      // Excluded files left untouched.
      expect(existsSync(join(repoDir, '.env'))).toBe(true);
      expect(existsSync(join(repoDir, 'ignored.log'))).toBe(true);
      expect(existsSync(join(repoDir, 'big.bin'))).toBe(true);

      // Undo the rollback itself using pre-rollback snapshot!
      await snapSvc.rollback(rolled.preRollbackSnapshotId);
      expect(readFileSync(join(repoDir, 'new-file.txt'), 'utf8')).toBe('created after snapshot');
    } finally {
      opened.close();
    }
  }, 30_000);

  it('supports two parallel worktrees editing the same file, refuses dirty merges, reports conflicts without auto-resolve, refuses non-git/empty repos, and discards cleanly', async () => {
    const dataDir = makeTempDir('athanga-wt-data-');
    const repoDir = makeTempDir('athanga-wt-repo-');
    const git = await initGitRepoWithCommit(repoDir);
    const opened = openDatabase(dataDir);
    try {
      runMigrations(opened.db, opened.backupsDir);
      const mgr = new WorktreeManager(dataDir, git, new WorktreesRepo(opened.db));

      // Non-git refusal
      const nonGitDir = makeTempDir('athanga-nongit-');
      await expect(mgr.create({ projectId: 'p1', projectRoot: nonGitDir })).rejects.toThrow(
        /not a Git repository/i,
      );

      // Empty repo refusal
      const emptyRepo = makeTempDir('athanga-emptygit-');
      await git.init(emptyRepo);
      await expect(mgr.create({ projectId: 'p1', projectRoot: emptyRepo })).rejects.toThrow(
        /no commits/i,
      );

      // Two worktrees edit the exact same file independently.
      const wt1 = await mgr.create({ projectId: 'p1', projectRoot: repoDir, label: 'agent-1' });
      const wt2 = await mgr.create({ projectId: 'p1', projectRoot: repoDir, label: 'agent-2' });
      wt1.files.write('app.txt', 'agent-1 change\r\n');
      wt2.files.write('app.txt', 'agent-2 change\r\n');
      expect(readFileSync(join(repoDir, 'app.txt'), 'utf8')).toBe('line1\r\nline2\r\n');
      expect(await wt1.diff()).toContain('agent-1 change');
      expect(await wt2.diff()).toContain('agent-2 change');

      // Merge refuses on dirty target folder.
      writeFileSync(join(repoDir, 'dirty.tmp'), 'uncommitted');
      await expect(mgr.merge(repoDir, wt1.record.id)).rejects.toThrow(/uncommitted changes/i);
      rmSync(join(repoDir, 'dirty.tmp'));

      // First merge succeeds cleanly.
      const m1 = await mgr.merge(repoDir, wt1.record.id);
      expect(m1.merged).toBe(true);
      expect(readFileSync(join(repoDir, 'app.txt'), 'utf8')).toContain('agent-1 change');

      // Second merge conflicts and aborts cleanly (never auto-resolves).
      const m2 = await mgr.merge(repoDir, wt2.record.id);
      expect(m2.merged).toBe(false);
      expect(m2.conflicts).toContain('app.txt');
      expect(await git.isClean(repoDir)).toBe(true);

      // Discard cleans up worktree dir, branch, and updates DB status.
      const discarded = await mgr.discard(repoDir, wt2.record.id);
      expect(discarded).toBe(true);
      expect(existsSync(wt2.root)).toBe(false);
      expect(mgr.get(wt2.record.id)?.status).toBe('discarded');
      await mgr.discard(repoDir, wt1.record.id);
    } finally {
      opened.close();
    }
  }, 30_000);

  it('validates Docker pinning & hardening flags, kills container on cancel, cleans leftovers, requests image pull approval, and verifies full policy matrix', async () => {
    const mountDir = makeTempDir('athanga-docker-mount-');

    // Image pinning checks
    expect(validateDockerImage(DEFAULT_DOCKER_IMAGE)).toBe(DEFAULT_DOCKER_IMAGE);
    expect(() => validateDockerImage('node:latest')).toThrow(/latest/i);
    expect(() => validateDockerImage('node')).toThrow(/exact version/i);

    const args = buildDockerRunArgs({
      containerName: 'athanga-run-test1',
      image: DEFAULT_DOCKER_IMAGE,
      mountPath: mountDir,
      projectId: 'p1',
      envId: 'e1',
      command: 'echo hi',
    });
    expect(args).toEqual(
      expect.arrayContaining([
        '--rm',
        '--cap-drop=ALL',
        '--security-opt=no-new-privileges',
        '--user=1000:1000',
        '--network=none',
        '--read-only',
        '--label',
        'athanga.managed=1',
      ]),
    );
    expect(args.join(' ')).not.toContain('docker.sock');

    // Fake runner: missing Docker -> unavailable
    const missing = makeFakeDockerRunner({ available: false });
    const missingBackend = new DockerBackend(missing.runner);
    expect((await missingBackend.check(true)).available).toBe(false);

    // Fake runner: cancel kills container by name; leftover cleanup removes labeled containers.
    const fake = makeFakeDockerRunner({
      available: true,
      imagePresent: false,
      leftovers: ['athanga-run-orphan1'],
    });
    const backend = new DockerBackend(fake.runner);
    const cleaned = await backend.cleanupLeftoverContainers();
    expect(cleaned).toEqual(['athanga-run-orphan1']);

    // Image pull asks M12 approval hook first.
    await expect(
      backend.ensureImage('p1', DEFAULT_DOCKER_IMAGE, {
        askNetwork: async () => false,
        askImagePull: async () => false,
      }),
    ).rejects.toThrow(/denied/i);

    const dockerEnv = new DockerEnvironment({
      projectId: 'p1',
      envId: 'e1',
      mountRoot: mountDir,
      backend,
      diffFn: async () => '',
    });
    const ac = new AbortController();
    const proc = dockerEnv.exec('sleep', ['60'], { signal: ac.signal });
    ac.abort();
    const res = await proc.done;
    expect(res.aborted).toBe(true);
    expect(fake.calls.some((c) => c[0] === 'kill' && c[1]?.startsWith('athanga-run-'))).toBe(true);

    // Policy matrix checks
    expect(
      selectEnvironmentPolicy({
        taskKind: 'ide',
        isGitRepo: true,
        trusted: true,
        dockerAvailable: true,
      }).kind,
    ).toBe('direct');
    expect(
      selectEnvironmentPolicy({
        taskKind: 'agent',
        isGitRepo: true,
        trusted: true,
        dockerAvailable: true,
      }).kind,
    ).toBe('worktree');
    const untrustedMissing = selectEnvironmentPolicy({
      taskKind: 'agent',
      isGitRepo: true,
      trusted: false,
      dockerAvailable: false,
    });
    expect(untrustedMissing.available).toBe(false);
    expect(untrustedMissing.requiresConfirmation).toBe(true);
    expect(untrustedMissing.warning).toMatch(/NOT a security sandbox/i);
  });

  it('keeps merge/discard/rollback out of ToolRegistry and enforces CR-010 guardrails', async () => {
    const root = makeTempDir('athanga-wp16-core-');
    const dataDir = join(root, 'data');
    const logsDir = join(root, 'logs');
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(logsDir, { recursive: true });

    let sendCtrl: ((m: unknown) => void) | null = null;
    const host = new CoreHost({
      controlPort: {
        send: () => undefined,
        onMessage: (cb) => {
          sendCtrl = cb;
        },
      },
    });
    const [server, client] = createMemoryTransportPair();
    host.attachTransport(server);
    sendCtrl?.({ kind: 'paths', dataDir, logsDir });
    await new Promise((r) => setTimeout(r, 40));
    try {
      const toolNames = host
        .getToolRegistry()!
        .list()
        .map((t) => t.name.toLowerCase());
      expect(toolNames).not.toContain('merge');
      expect(toolNames).not.toContain('discard');
      expect(toolNames).not.toContain('rollback');

      // CR-010 unit check on PermissionGuard: untrusted refuses allow-everything & taint ALWAYS asks.
      const opened = openDatabase(makeTempDir('athanga-cr010-'));
      try {
        runMigrations(opened.db, opened.backupsDir);
        const now = new Date().toISOString();
        opened.db
          .prepare(
            'INSERT INTO projects (id, name, path, trust, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
          )
          .run('trusted-p', 'Trusted', 'C:\\trusted', 'trusted', now, now);
        opened.db
          .prepare(
            'INSERT INTO projects (id, name, path, trust, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
          )
          .run('untrusted-p', 'Untrusted', 'C:\\untrusted', 'untrusted', now, now);
        const guard = new PermissionGuard({
          rules: new PermissionRulesRepo(opened.db),
          audit: new AuditLogRepo(opened.db),
          settings: new SettingsRepo(opened.db),
          redactor: new Redactor(),
          isProjectTrusted: (id) => id === 'trusted-p',
        });
        expect(() =>
          guard.setAllowEverything(
            {
              directEnabled: true,
              dockerEnabled: false,
              scopeWrite: true,
              scopeExecute: true,
              scopeNetwork: true,
              scopeMcpPlugin: true,
              allowSecretFiles: false,
              allowOutsideProject: false,
              overrideTaint: true,
            },
            'untrusted-p',
          ),
        ).toThrow(/untrusted/i);

        guard.setAllowEverything(
          {
            directEnabled: true,
            dockerEnabled: true,
            scopeWrite: true,
            scopeExecute: true,
            scopeNetwork: true,
            scopeMcpPlugin: true,
            allowSecretFiles: false,
            allowOutsideProject: false,
            overrideTaint: true,
          },
          'trusted-p',
        );
        const taintedNet = guard.check({
          toolName: 'WebFetch',
          riskTier: 'network',
          target: 'https://example.com',
          projectId: 'trusted-p',
          env: 'direct',
          tainted: true,
          source: 'agent',
        });
        expect(taintedNet.decision).toBe('ask');
        expect(taintedNet.reason).toMatch(/taint/i);
      } finally {
        opened.close();
      }

      // Quick RPC smoke for env.docker.check via CoreHost
      const id = newId();
      const res = await new Promise<ResponseMessage>((resolve, reject) => {
        const t = setTimeout(() => reject(new Error('timeout')), 10_000);
        const off = client.onMessage((raw) => {
          const m = raw as ProtocolMessage;
          if (m.kind === 'response' && m.id === id) {
            clearTimeout(t);
            off();
            resolve(m);
          }
        });
        client.send({ kind: 'request', id, method: 'env.dockerCheck', params: {} });
      });
      expect(res.ok).toBe(true);
    } finally {
      await host.shutdown();
    }
  }, 15_000);
});
