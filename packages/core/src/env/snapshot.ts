import { createHash } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { isSecretFileName } from '../context/instructions.js';
import { CoreError } from '../router.js';
import type { GitService } from './git.js';
import type { SnapshotKind, SnapshotRecord, SnapshotsRepo } from './repositories.js';

export const SNAPSHOT_MAX_FILE_BYTES = 5 * 1024 * 1024;
export const SNAPSHOT_MAX_TOTAL_BYTES = 100 * 1024 * 1024;
export const SNAPSHOT_DEFAULT_RETENTION = 50;

/** Heavy/internal folders skipped even if NOT listed in `.gitignore` (WP-16 Condition #7). */
export const SNAPSHOT_HEAVY_SKIP_DIRS = new Set([
  '.git',
  'node_modules',
  'dist',
  'out',
  'build',
  '.next',
  '.venv',
  'venv',
  '__pycache__',
  'target',
  '.cache',
]);

export interface SnapshotCreateResult {
  snapshot: SnapshotRecord;
  skippedLarge: string[];
  skippedSecrets: string[];
  totalCapReached: boolean;
  notices: string[];
}

export interface SnapshotRollbackPreview {
  snapshotId: string;
  willOverwrite: string[];
  willDelete: string[];
  willRestore: string[];
  notices: string[];
  diskUseBytes: number;
}

export interface SnapshotRollbackResult {
  restoredSnapshotId: string;
  preRollbackSnapshotId: string;
  overwrittenCount: number;
  deletedCount: number;
  restoredCount: number;
  notices: string[];
}

function normRootKey(root: string): string {
  const abs = resolve(root);
  const key = process.platform === 'win32' ? abs.toLowerCase() : abs;
  return createHash('sha256').update(key, 'utf8').digest('hex').slice(0, 16);
}

function computeDirBytes(dirPath: string): number {
  if (!existsSync(dirPath)) {
    return 0;
  }
  let total = 0;
  const walk = (cur: string) => {
    for (const entry of readdirSync(cur)) {
      const full = join(cur, entry);
      try {
        const st = lstatSync(full);
        if (st.isDirectory()) {
          walk(full);
        } else if (st.isFile()) {
          total += st.size;
        }
      } catch {
        // Ignore transient entries.
      }
    }
  };
  walk(dirPath);
  return total;
}

/**
 * Isolated shadow-git snapshot service (`M13-B`, WP-16, `F-26`).
 * - One store per environment root under `<dataDir>/snapshots/<hash>/`.
 * - Never touches the user's real `.git/` directory, branches, or history.
 * - Uses `core.autocrlf=false`, `core.longpaths=true`, ignores global/system config & hooks.
 * - Enforces per-file (5 MB) & total (100 MB) caps, heavy-folder skip list, and WP-07 secret deny list.
 * - Serializes operations with an in-process mutex per store; retains latest 50 snapshots.
 */
export class SnapshotService {
  private readonly snapshotsRoot: string;
  private readonly emptyHooksDir: string;
  private readonly locks = new Map<string, Promise<void>>();
  private readonly retention: number;

  constructor(
    private readonly dataDir: string,
    private readonly git: GitService,
    private readonly repo: SnapshotsRepo,
    options: { retention?: number | undefined } = {},
  ) {
    this.snapshotsRoot = join(dataDir, 'snapshots');
    this.emptyHooksDir = join(this.snapshotsRoot, '.empty-hooks');
    this.retention = options.retention ?? SNAPSHOT_DEFAULT_RETENTION;
    mkdirSync(this.emptyHooksDir, { recursive: true });
  }

  getStorePath(envRoot: string): string {
    return join(this.snapshotsRoot, normRootKey(realpathSync(resolve(envRoot))));
  }

  private async withStoreLock<T>(storePath: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.locks.get(storePath) ?? Promise.resolve();
    let release!: () => void;
    const next = new Promise<void>((res) => {
      release = res;
    });
    this.locks.set(
      storePath,
      prev.then(() => next),
    );
    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (this.locks.get(storePath) === next) {
        this.locks.delete(storePath);
      }
    }
  }

  private shadowEnv(storePath: string, envRoot: string): Record<string, string> {
    const devNull = process.platform === 'win32' ? 'NUL' : '/dev/null';
    return {
      GIT_DIR: storePath,
      GIT_WORK_TREE: envRoot,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: devNull,
      GIT_AUTHOR_NAME: 'Athanga',
      GIT_AUTHOR_EMAIL: 'snapshot@athanga.local',
      GIT_COMMITTER_NAME: 'Athanga',
      GIT_COMMITTER_EMAIL: 'snapshot@athanga.local',
    };
  }

  private shadowConfigArgs(): string[] {
    return [
      '-c',
      'core.autocrlf=false',
      '-c',
      'core.safecrlf=false',
      '-c',
      `core.hooksPath=${this.emptyHooksDir}`,
      '-c',
      'core.longpaths=true',
      '-c',
      'core.quotepath=false',
    ];
  }

  private async ensureStore(storePath: string, envRoot: string): Promise<void> {
    if (existsSync(join(storePath, 'HEAD'))) {
      return;
    }
    mkdirSync(storePath, { recursive: true });
    const res = await this.git.runWithEnv(envRoot, [...this.shadowConfigArgs(), 'init', '--bare'], {
      GIT_DIR: storePath,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
    });
    if (res.exitCode !== 0) {
      throw new CoreError(
        'ENV_UNAVAILABLE',
        res.stderr.trim() || 'Could not initialize snapshot store.',
      );
    }
    // Disable bare flag after init so GIT_WORK_TREE commits work cleanly.
    await this.git.runWithEnv(
      envRoot,
      [...this.shadowConfigArgs(), 'config', 'core.bare', 'false'],
      this.shadowEnv(storePath, envRoot),
    );
    await this.git.runWithEnv(
      envRoot,
      [...this.shadowConfigArgs(), 'config', 'core.autocrlf', 'false'],
      this.shadowEnv(storePath, envRoot),
    );
    await this.git.runWithEnv(
      envRoot,
      [...this.shadowConfigArgs(), 'config', 'core.longpaths', 'true'],
      this.shadowEnv(storePath, envRoot),
    );
  }

  /**
   * Lists candidate relative file paths eligible for snapshotting.
   * Respects `.gitignore` (when a repo exists), skips heavy folders even if not ignored,
   * skips secret-looking files (`isSecretFileName`), and applies per-file & total byte caps.
   */
  private async scanEligibleFiles(envRoot: string): Promise<{
    included: string[];
    skippedLarge: string[];
    skippedSecrets: string[];
    totalBytes: number;
    totalCapReached: boolean;
  }> {
    const ignoredSet = new Set<string>();
    const hasGit = existsSync(join(envRoot, '.git'));
    const allFiles: string[] = [];

    const walk = (cur: string) => {
      for (const entry of readdirSync(cur).sort((a, b) => a.localeCompare(b))) {
        if (SNAPSHOT_HEAVY_SKIP_DIRS.has(entry)) {
          continue;
        }
        const full = join(cur, entry);
        let st;
        try {
          st = lstatSync(full);
        } catch {
          continue;
        }
        if (st.isSymbolicLink()) {
          continue;
        }
        if (st.isDirectory()) {
          walk(full);
        } else if (st.isFile()) {
          allFiles.push(relative(envRoot, full).replace(/\\/g, '/'));
        }
      }
    };
    walk(envRoot);

    // Ask the project's git which paths are ignored (read-only check-ignore; never mutates .git!).
    if (hasGit && allFiles.length > 0) {
      const checkRes = await this.git.runWithEnv(
        envRoot,
        ['-c', 'core.quotepath=false', 'check-ignore', '--stdin'],
        {},
        allFiles.join('\n') + '\n',
      );
      if (checkRes.exitCode === 0) {
        for (const line of checkRes.stdout.split(/\r?\n/)) {
          const t = line.trim();
          if (t) ignoredSet.add(t);
        }
      }
    }

    const included: string[] = [];
    const skippedLarge: string[] = [];
    const skippedSecrets: string[] = [];
    let totalBytes = 0;
    let totalCapReached = false;

    for (const rel of allFiles) {
      if (ignoredSet.has(rel)) {
        continue;
      }
      if (isSecretFileName(rel)) {
        skippedSecrets.push(rel);
        continue;
      }
      let size: number;
      try {
        size = statSync(join(envRoot, rel)).size;
      } catch {
        continue;
      }
      if (size > SNAPSHOT_MAX_FILE_BYTES) {
        skippedLarge.push(rel);
        continue;
      }
      if (totalBytes + size > SNAPSHOT_MAX_TOTAL_BYTES) {
        totalCapReached = true;
        continue;
      }
      totalBytes += size;
      included.push(rel);
    }

    return { included, skippedLarge, skippedSecrets, totalBytes, totalCapReached };
  }

  private async listTreeFiles(
    storePath: string,
    envRoot: string,
    commitHash: string,
  ): Promise<Map<string, string>> {
    const res = await this.git.runWithEnv(
      envRoot,
      [...this.shadowConfigArgs(), 'ls-tree', '-r', '-z', commitHash],
      this.shadowEnv(storePath, envRoot),
    );
    const map = new Map<string, string>();
    if (res.exitCode !== 0) {
      return map;
    }
    for (const rec of res.stdout.split('\0')) {
      if (!rec) continue;
      const tab = rec.indexOf('\t');
      if (tab === -1) continue;
      const meta = rec.slice(0, tab).split(' ');
      const filePath = rec.slice(tab + 1);
      const blobHash = meta[2] ?? '';
      if (filePath && blobHash) {
        map.set(filePath, blobHash);
      }
    }
    return map;
  }

  private async hashFileInStore(
    storePath: string,
    envRoot: string,
    relPath: string,
  ): Promise<string | null> {
    const full = join(envRoot, relPath);
    if (!existsSync(full)) return null;
    const res = await this.git.runWithEnv(
      envRoot,
      [...this.shadowConfigArgs(), 'hash-object', '--no-filters', '--', full],
      this.shadowEnv(storePath, envRoot),
    );
    return res.exitCode === 0 ? res.stdout.trim() : null;
  }

  async create(input: {
    projectId: string;
    envRoot: string;
    label?: string | undefined;
    kind?: SnapshotKind | undefined;
  }): Promise<SnapshotCreateResult> {
    const rootReal = realpathSync(resolve(input.envRoot));
    const storePath = this.getStorePath(rootReal);

    return this.withStoreLock(storePath, async () => {
      await this.ensureStore(storePath, rootReal);
      const env = this.shadowEnv(storePath, rootReal);
      const scan = await this.scanEligibleFiles(rootReal);

      // Rebuild index fresh from disk so deletions/exclusions are exact.
      const idxPath = join(storePath, 'index');
      if (existsSync(idxPath)) {
        rmSync(idxPath, { force: true });
      }
      if (scan.included.length > 0) {
        // Chunk path additions to avoid Windows command-line length limits.
        const chunkSize = 80;
        for (let i = 0; i < scan.included.length; i += chunkSize) {
          const chunk = scan.included.slice(i, i + chunkSize);
          const addRes = await this.git.runWithEnv(
            rootReal,
            [...this.shadowConfigArgs(), 'add', '--force', '--', ...chunk],
            env,
          );
          if (addRes.exitCode !== 0) {
            throw new CoreError(
              'ENV_UNAVAILABLE',
              addRes.stderr.trim() || 'Snapshot git add failed.',
            );
          }
        }
      }

      const msg = input.label?.trim() || `${input.kind ?? 'manual'} snapshot`;
      const commitRes = await this.git.runWithEnv(
        rootReal,
        [...this.shadowConfigArgs(), 'commit', '--allow-empty', '--no-verify', '-m', msg],
        env,
      );
      if (commitRes.exitCode !== 0) {
        throw new CoreError(
          'ENV_UNAVAILABLE',
          commitRes.stderr.trim() || 'Snapshot git commit failed.',
        );
      }

      const hashRes = await this.git.runWithEnv(
        rootReal,
        [...this.shadowConfigArgs(), 'rev-parse', 'HEAD'],
        env,
      );
      const commitHash = hashRes.stdout.trim();
      const snapshot = this.repo.create({
        projectId: input.projectId,
        envRoot: rootReal,
        storePath,
        commitHash,
        label: msg,
        kind: input.kind ?? 'manual',
        fileCount: scan.included.length,
        totalBytes: scan.totalBytes,
        skippedCount: scan.skippedLarge.length + scan.skippedSecrets.length,
      });

      this.enforceRetention(storePath);

      const notices: string[] = [];
      if (scan.skippedLarge.length > 0) {
        notices.push(
          `Skipped ${scan.skippedLarge.length} large file(s) exceeding ${SNAPSHOT_MAX_FILE_BYTES} bytes: ${scan.skippedLarge.slice(0, 5).join(', ')}`,
        );
      }
      if (scan.skippedSecrets.length > 0) {
        notices.push(
          `Skipped ${scan.skippedSecrets.length} secret-looking file(s) (never saved in snapshots).`,
        );
      }
      if (scan.totalCapReached) {
        notices.push(
          `Total snapshot cap (${SNAPSHOT_MAX_TOTAL_BYTES} bytes) reached; extra files skipped.`,
        );
      }

      return {
        snapshot,
        skippedLarge: scan.skippedLarge,
        skippedSecrets: scan.skippedSecrets,
        totalCapReached: scan.totalCapReached,
        notices,
      };
    });
  }

  private enforceRetention(storePath: string): void {
    const list = this.repo.listByStore(storePath);
    if (list.length <= this.retention) {
      return;
    }
    for (const stale of list.slice(this.retention)) {
      this.repo.delete(stale.id);
    }
  }

  private async computeDiff(
    snapshot: SnapshotRecord,
  ): Promise<{ willOverwrite: string[]; willDelete: string[]; willRestore: string[] }> {
    const treeMap = await this.listTreeFiles(
      snapshot.storePath,
      snapshot.envRoot,
      snapshot.commitHash,
    );
    const currentScan = await this.scanEligibleFiles(snapshot.envRoot);
    const currentSet = new Set(currentScan.included);

    const willOverwrite: string[] = [];
    const willRestore: string[] = [];
    const willDelete: string[] = [];

    for (const [rel, snapBlob] of treeMap.entries()) {
      if (!currentSet.has(rel)) {
        willRestore.push(rel);
        continue;
      }
      const curBlob = await this.hashFileInStore(snapshot.storePath, snapshot.envRoot, rel);
      if (curBlob !== snapBlob) {
        willOverwrite.push(rel);
      }
    }

    for (const rel of currentScan.included) {
      if (!treeMap.has(rel)) {
        willDelete.push(rel);
      }
    }

    willOverwrite.sort();
    willDelete.sort();
    willRestore.sort();
    return { willOverwrite, willDelete, willRestore };
  }

  async previewRollback(snapshotId: string): Promise<SnapshotRollbackPreview> {
    const snap = this.repo.getById(snapshotId);
    if (!snap) {
      throw new CoreError('NOT_FOUND', `Snapshot not found: ${snapshotId}`);
    }
    return this.withStoreLock(snap.storePath, async () => {
      const diff = await this.computeDiff(snap);
      return {
        snapshotId: snap.id,
        ...diff,
        notices: [
          'Ignored files, heavy folders, skipped large files, and secret-looking files are not covered by snapshots.',
          'Rollback cannot undo effects outside this folder (e.g. databases, network requests, or published packages).',
          'A pre-rollback snapshot will be taken automatically so this rollback can be undone.',
        ],
        diskUseBytes: computeDirBytes(snap.storePath),
      };
    });
  }

  async rollback(snapshotId: string): Promise<SnapshotRollbackResult> {
    const snap = this.repo.getById(snapshotId);
    if (!snap) {
      throw new CoreError('NOT_FOUND', `Snapshot not found: ${snapshotId}`);
    }

    // Take an automatic pre-rollback snapshot FIRST so rollback itself is undoable (Condition #8).
    const pre = await this.create({
      projectId: snap.projectId,
      envRoot: snap.envRoot,
      label: `pre-rollback before ${snap.id.slice(0, 8)}`,
      kind: 'pre_rollback',
    });

    return this.withStoreLock(snap.storePath, async () => {
      const diff = await this.computeDiff(snap);
      const env = this.shadowEnv(snap.storePath, snap.envRoot);

      // Delete eligible files created after the target snapshot.
      for (const rel of diff.willDelete) {
        const full = join(snap.envRoot, rel);
        if (existsSync(full)) {
          rmSync(full, { force: true });
        }
      }

      // Restore edited & deleted files byte-exact from git object store (no CRLF translation!).
      const toRestore = [...diff.willOverwrite, ...diff.willRestore];
      for (const rel of toRestore) {
        const blobRes = await this.git.runWithEnvBinary(
          snap.envRoot,
          [...this.shadowConfigArgs(), 'show', `${snap.commitHash}:${rel}`],
          env,
        );
        if (blobRes.exitCode !== 0) {
          throw new CoreError('ENV_UNAVAILABLE', `Failed to restore "${rel}" from snapshot.`);
        }
        const full = join(snap.envRoot, rel);
        mkdirSync(join(full, '..'), { recursive: true });
        writeFileSync(full, blobRes.stdoutBuffer);
      }

      return {
        restoredSnapshotId: snap.id,
        preRollbackSnapshotId: pre.snapshot.id,
        overwrittenCount: diff.willOverwrite.length,
        deletedCount: diff.willDelete.length,
        restoredCount: diff.willRestore.length,
        notices: [
          'Pre-rollback snapshot created so you can undo this rollback.',
          'Ignored, heavy, large, and secret-looking files were left untouched.',
        ],
      };
    });
  }

  list(projectId: string, envRoot?: string): { snapshots: SnapshotRecord[]; diskUseBytes: number } {
    const resolvedRoot = envRoot ? realpathSync(resolve(envRoot)) : undefined;
    const snapshots = this.repo.listByProject(projectId, resolvedRoot);
    const stores = new Set(snapshots.map((s) => s.storePath));
    let diskUseBytes = 0;
    for (const sp of stores) {
      diskUseBytes += computeDirBytes(sp);
    }
    return { snapshots, diskUseBytes };
  }

  deleteProjectSnapshots(projectId: string): { removedRows: number; removedBytes: number } {
    const snaps = this.repo.listByProject(projectId);
    const stores = new Set(snaps.map((s) => s.storePath));
    let removedBytes = 0;
    for (const sp of stores) {
      removedBytes += computeDirBytes(sp);
      // Only remove store dir if no other project shares it.
      const remaining = this.repo.listByStore(sp).filter((s) => s.projectId !== projectId);
      if (remaining.length === 0 && existsSync(sp)) {
        rmSync(sp, { recursive: true, force: true });
      }
    }
    for (const s of snaps) {
      this.repo.delete(s.id);
    }
    return { removedRows: snaps.length, removedBytes };
  }

  /** Helper used to copy a non-git folder into an isolated Docker workspace copy. */
  async copyCleanWorkspace(
    sourceRoot: string,
    destRoot: string,
  ): Promise<{ fileCount: number; skippedCount: number }> {
    const rootReal = realpathSync(resolve(sourceRoot));
    const scan = await this.scanEligibleFiles(rootReal);
    mkdirSync(destRoot, { recursive: true });
    for (const rel of scan.included) {
      const src = join(rootReal, rel);
      const dst = join(destRoot, rel);
      mkdirSync(join(dst, '..'), { recursive: true });
      writeFileSync(dst, readFileSync(src));
    }
    return {
      fileCount: scan.included.length,
      skippedCount: scan.skippedLarge.length + scan.skippedSecrets.length,
    };
  }
}
