import { existsSync, mkdirSync, readdirSync, statSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { CoreError } from '../router.js';

export const DB_FILE_NAME = 'athanga.db';
export const BACKUPS_DIR_NAME = 'backups';
export const ATTACHMENTS_DIR_NAME = 'attachments';
export const MAX_BACKUPS = 3;

export interface OpenedDatabase {
  readonly db: DatabaseSync;
  readonly dbPath: string;
  readonly backupsDir: string;
  readonly attachmentsDir: string;
  close(): void;
}

/** Runs `fn` inside a synchronous SQLite transaction (`BEGIN` / `COMMIT` / `ROLLBACK`). */
export function withTransaction<T>(db: DatabaseSync, fn: () => T): T {
  db.exec('BEGIN');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (err) {
    try {
      db.exec('ROLLBACK');
    } catch {
      // Ignore rollback errors if connection already broke.
    }
    throw err;
  }
}

/**
 * Creates a consistent snapshot of `athanga.db` using `VACUUM INTO` (safe under WAL mode)
 * and keeps only the newest `maxKeep` backups in `backupsDir`.
 */
export function backupDatabase(
  db: DatabaseSync,
  backupsDir: string,
  maxKeep: number = MAX_BACKUPS,
  label = 'pre-migrate',
): string {
  mkdirSync(backupsDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const safeLabel = label.replace(/[^a-zA-Z0-9_-]/g, '-');
  const backupPath = join(
    backupsDir,
    `athanga-${safeLabel}-${stamp}-${process.hrtime.bigint()}.db`,
  );
  // Escape single quotes for SQLite string literal (VACUUM INTO takes a literal path).
  const escaped = backupPath.replace(/'/g, "''");
  db.exec(`VACUUM INTO '${escaped}'`);

  pruneBackups(backupsDir, maxKeep);
  return backupPath;
}

/** Keeps the newest `maxKeep` backup `.db` files in `backupsDir`. */
export function pruneBackups(backupsDir: string, maxKeep: number = MAX_BACKUPS): void {
  if (!existsSync(backupsDir)) {
    return;
  }
  const files = readdirSync(backupsDir)
    .filter((name) => name.startsWith('athanga-') && name.endsWith('.db'))
    .map((name) => {
      const fullPath = join(backupsDir, name);
      return { fullPath, mtimeMs: statSync(fullPath).mtimeMs, name };
    })
    .sort((a, b) =>
      a.mtimeMs !== b.mtimeMs ? b.mtimeMs - a.mtimeMs : b.name.localeCompare(a.name),
    );

  for (const stale of files.slice(Math.max(0, maxKeep))) {
    try {
      unlinkSync(stale.fullPath);
    } catch {
      // Ignore concurrent deletion.
    }
  }
}

/**
 * Opens `athanga.db` in `dataDir`, creates `backups/` and `attachments/`,
 * enables `WAL`, `foreign_keys`, and `secure_delete`, and runs `PRAGMA quick_check(1)`.
 * Corrupt database files are preserved untouched and never silently deleted.
 */
export function openDatabase(dataDir: string): OpenedDatabase {
  mkdirSync(dataDir, { recursive: true });
  const backupsDir = join(dataDir, BACKUPS_DIR_NAME);
  const attachmentsDir = join(dataDir, ATTACHMENTS_DIR_NAME);
  mkdirSync(backupsDir, { recursive: true });
  mkdirSync(attachmentsDir, { recursive: true });

  const dbPath = join(dataDir, DB_FILE_NAME);
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(dbPath);
    db.exec('PRAGMA journal_mode = WAL;');
    db.exec('PRAGMA foreign_keys = ON;');
    db.exec('PRAGMA secure_delete = ON;');
    const check = db.prepare('PRAGMA quick_check(1)').get() as { quick_check?: string } | undefined;
    if (!check || check.quick_check !== 'ok') {
      throw new Error(`Integrity check failed: ${String(check?.quick_check ?? 'unknown')}`);
    }
  } catch (err) {
    try {
      db?.close();
    } catch {
      // Ignore close error on broken handle.
    }
    const detail = err instanceof Error ? err.message : String(err);
    throw new CoreError(
      'TOOL_FAILED',
      `Database at "${dbPath}" appears damaged (${detail}). The file was kept untouched; inspect backups in "${backupsDir}".`,
    );
  }

  const openedDb = db;
  let closed = false;
  return {
    db: openedDb,
    dbPath,
    backupsDir,
    attachmentsDir,
    close() {
      if (!closed) {
        closed = true;
        openedDb.close();
      }
    },
  };
}
