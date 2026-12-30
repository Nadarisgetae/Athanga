import type { DatabaseSync } from 'node:sqlite';
import { newId, nowIso } from '@athanga/shared';

export type WorktreeStatus = 'active' | 'merged' | 'discarded' | 'missing';

export interface WorktreeRecord {
  id: string;
  projectId: string;
  label: string | null;
  branchName: string;
  baseBranch: string;
  rootPath: string;
  status: WorktreeStatus;
  includeUncommitted: boolean;
  includeIgnored: boolean;
  createdAt: string;
  updatedAt: string;
}

export type SnapshotKind = 'manual' | 'step' | 'pre_rollback' | 'baseline';

export interface SnapshotRecord {
  id: string;
  projectId: string;
  envRoot: string;
  storePath: string;
  commitHash: string;
  label: string | null;
  kind: SnapshotKind;
  fileCount: number;
  totalBytes: number;
  skippedCount: number;
  createdAt: string;
}

interface WorktreeRow {
  id: string;
  project_id: string;
  label: string | null;
  branch_name: string;
  base_branch: string;
  root_path: string;
  status: WorktreeStatus;
  include_uncommitted: number;
  include_ignored: number;
  created_at: string;
  updated_at: string;
}

interface SnapshotRow {
  id: string;
  project_id: string;
  env_root: string;
  store_path: string;
  commit_hash: string;
  label: string | null;
  kind: SnapshotKind;
  file_count: number;
  total_bytes: number;
  skipped_count: number;
  created_at: string;
}

function mapWorktree(r: WorktreeRow): WorktreeRecord {
  return {
    id: r.id,
    projectId: r.project_id,
    label: r.label,
    branchName: r.branch_name,
    baseBranch: r.base_branch,
    rootPath: r.root_path,
    status: r.status,
    includeUncommitted: r.include_uncommitted === 1,
    includeIgnored: r.include_ignored === 1,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

function mapSnapshot(r: SnapshotRow): SnapshotRecord {
  return {
    id: r.id,
    projectId: r.project_id,
    envRoot: r.env_root,
    storePath: r.store_path,
    commitHash: r.commit_hash,
    label: r.label,
    kind: r.kind,
    fileCount: r.file_count,
    totalBytes: r.total_bytes,
    skippedCount: r.skipped_count,
    createdAt: r.created_at,
  };
}

/** SQLite repository for `worktrees` (owner `M13`, Migration 7 / CR-011). */
export class WorktreesRepo {
  constructor(private readonly db: DatabaseSync) {}

  create(input: {
    id?: string | undefined;
    projectId: string;
    label?: string | null | undefined;
    branchName: string;
    baseBranch: string;
    rootPath: string;
    includeUncommitted?: boolean | undefined;
    includeIgnored?: boolean | undefined;
  }): WorktreeRecord {
    const id = input.id ?? newId();
    const now = nowIso();
    this.db
      .prepare(
        `INSERT INTO worktrees (
           id, project_id, label, branch_name, base_branch, root_path,
           status, include_uncommitted, include_ignored, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.projectId,
        input.label ?? null,
        input.branchName,
        input.baseBranch,
        input.rootPath,
        input.includeUncommitted ? 1 : 0,
        input.includeIgnored ? 1 : 0,
        now,
        now,
      );
    return this.getById(id)!;
  }

  getById(id: string): WorktreeRecord | null {
    const row = this.db.prepare('SELECT * FROM worktrees WHERE id = ?').get(id) as unknown as
      WorktreeRow | undefined;
    return row ? mapWorktree(row) : null;
  }

  listByProject(projectId: string): WorktreeRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM worktrees WHERE project_id = ? ORDER BY created_at DESC')
      .all(projectId) as unknown as WorktreeRow[];
    return rows.map(mapWorktree);
  }

  listAll(): WorktreeRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM worktrees ORDER BY created_at DESC')
      .all() as unknown as WorktreeRow[];
    return rows.map(mapWorktree);
  }

  updateStatus(id: string, status: WorktreeStatus): void {
    this.db
      .prepare('UPDATE worktrees SET status = ?, updated_at = ? WHERE id = ?')
      .run(status, nowIso(), id);
  }

  delete(id: string): boolean {
    const res = this.db.prepare('DELETE FROM worktrees WHERE id = ?').run(id);
    return Number(res.changes ?? 0) > 0;
  }
}

/** SQLite repository for `snapshots` (owner `M13`, Migration 7 / CR-011). */
export class SnapshotsRepo {
  constructor(private readonly db: DatabaseSync) {}

  create(input: {
    id?: string | undefined;
    projectId: string;
    envRoot: string;
    storePath: string;
    commitHash: string;
    label?: string | null | undefined;
    kind?: SnapshotKind | undefined;
    fileCount: number;
    totalBytes: number;
    skippedCount: number;
  }): SnapshotRecord {
    const id = input.id ?? newId();
    const createdAt = nowIso();
    this.db
      .prepare(
        `INSERT INTO snapshots (
           id, project_id, env_root, store_path, commit_hash, label,
           kind, file_count, total_bytes, skipped_count, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.projectId,
        input.envRoot,
        input.storePath,
        input.commitHash,
        input.label ?? null,
        input.kind ?? 'manual',
        input.fileCount,
        input.totalBytes,
        input.skippedCount,
        createdAt,
      );
    return this.getById(id)!;
  }

  getById(id: string): SnapshotRecord | null {
    const row = this.db.prepare('SELECT * FROM snapshots WHERE id = ?').get(id) as unknown as
      SnapshotRow | undefined;
    return row ? mapSnapshot(row) : null;
  }

  listByProject(projectId: string, envRoot?: string): SnapshotRecord[] {
    const rows = envRoot
      ? (this.db
          .prepare(
            'SELECT * FROM snapshots WHERE project_id = ? AND LOWER(env_root) = LOWER(?) ORDER BY created_at DESC, rowid DESC',
          )
          .all(projectId, envRoot) as unknown as SnapshotRow[])
      : (this.db
          .prepare(
            'SELECT * FROM snapshots WHERE project_id = ? ORDER BY created_at DESC, rowid DESC',
          )
          .all(projectId) as unknown as SnapshotRow[]);
    return rows.map(mapSnapshot);
  }

  listByStore(storePath: string): SnapshotRecord[] {
    const rows = this.db
      .prepare(
        'SELECT * FROM snapshots WHERE LOWER(store_path) = LOWER(?) ORDER BY created_at DESC, rowid DESC',
      )
      .all(storePath) as unknown as SnapshotRow[];
    return rows.map(mapSnapshot);
  }

  listAll(): SnapshotRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM snapshots ORDER BY created_at DESC, rowid DESC')
      .all() as unknown as SnapshotRow[];
    return rows.map(mapSnapshot);
  }

  delete(id: string): boolean {
    const res = this.db.prepare('DELETE FROM snapshots WHERE id = ?').run(id);
    return Number(res.changes ?? 0) > 0;
  }
}
