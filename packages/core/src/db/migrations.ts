import type { DatabaseSync } from 'node:sqlite';
import { nowIso } from '@athanga/shared';
import { CoreError } from '../router.js';
import { backupDatabase, withTransaction } from './database.js';

export interface Migration {
  readonly version: number;
  readonly name: string;
  readonly sql: string;
}

/**
 * Forward-only numbered migrations (F-47).
 * Migration 1 creates the initial 7 tables from Master Plan Part 5.1.
 */
export const MIGRATIONS: readonly Migration[] = [
  {
    version: 1,
    name: 'initial-schema',
    sql: `
      CREATE TABLE settings (
        key TEXT PRIMARY KEY,
        value_json TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE projects (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        path TEXT NOT NULL UNIQUE,
        trust TEXT NOT NULL CHECK (trust IN ('untrusted', 'trusted')) DEFAULT 'untrusted',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE threads (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        mode TEXT NOT NULL CHECK (mode IN ('chat', 'ide', 'agent')) DEFAULT 'chat',
        project_id TEXT NULL REFERENCES projects(id) ON DELETE SET NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX idx_threads_project_id ON threads(project_id);
      CREATE INDEX idx_threads_updated_at ON threads(updated_at);

      CREATE TABLE messages (
        id TEXT PRIMARY KEY,
        thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
        role TEXT NOT NULL CHECK (role IN ('system', 'user', 'assistant', 'tool')),
        parts_json TEXT NOT NULL,
        model TEXT NULL,
        status TEXT NOT NULL CHECK (status IN ('streaming', 'done', 'cancelled', 'failed')),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX idx_messages_thread_id ON messages(thread_id, created_at);

      CREATE TABLE providers (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        format TEXT NOT NULL,
        base_url TEXT NOT NULL,
        enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)) DEFAULT 1,
        config_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      -- Metadata only: encrypted secrets live exclusively in vault.json (M4).
      CREATE TABLE provider_keys (
        id TEXT PRIMARY KEY,
        provider_id TEXT NOT NULL REFERENCES providers(id) ON DELETE CASCADE,
        label TEXT NOT NULL,
        last4 TEXT NOT NULL,
        purposes_json TEXT NOT NULL,
        enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)) DEFAULT 1,
        sort_order INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL
      );
      CREATE INDEX idx_provider_keys_provider_id ON provider_keys(provider_id);

      CREATE TABLE usage (
        id TEXT PRIMARY KEY,
        key_id TEXT NULL REFERENCES provider_keys(id) ON DELETE SET NULL,
        provider_id TEXT NOT NULL,
        model TEXT NOT NULL,
        input_tokens INTEGER NOT NULL DEFAULT 0,
        output_tokens INTEGER NOT NULL DEFAULT 0,
        attempt INTEGER NOT NULL DEFAULT 1,
        outcome TEXT NOT NULL,
        latency_ms INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL
      );
      CREATE INDEX idx_usage_key_id ON usage(key_id, created_at);
      CREATE INDEX idx_usage_created_at ON usage(created_at);
    `,
  },
  {
    version: 2,
    name: 'summaries-table',
    sql: `
      -- Rolling conversation summaries owned by M6 (WP-07).
      -- Nullable run_id is deferred until WP-17 when the runs table exists.
      CREATE TABLE summaries (
        id TEXT PRIMARY KEY,
        thread_id TEXT NOT NULL UNIQUE REFERENCES threads(id) ON DELETE CASCADE,
        text TEXT NOT NULL,
        covered_count INTEGER NOT NULL CHECK (covered_count >= 0),
        up_to_message_id TEXT NOT NULL,
        covered_hash TEXT NOT NULL,
        token_estimate INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
    `,
  },
];

export interface RunMigrationsResult {
  readonly fromVersion: number;
  readonly toVersion: number;
  readonly backupPath: string | null;
}

/**
 * Applies pending numbered migrations in order.
 * - Refuses to open databases newer than the app (`DB_NEWER_THAN_APP`).
 * - Backs up the database with `VACUUM INTO` before running pending migrations.
 */
export function runMigrations(
  db: DatabaseSync,
  backupsDir: string,
  migrations: readonly Migration[] = MIGRATIONS,
): RunMigrationsResult {
  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      applied_at TEXT NOT NULL
    );
  `);

  const row = db
    .prepare('SELECT COALESCE(MAX(version), 0) AS current FROM schema_migrations')
    .get() as { current: number } | undefined;
  const currentVersion = Number(row?.current ?? 0);
  const maxAppVersion = migrations.reduce((max, m) => Math.max(max, m.version), 0);

  if (currentVersion > maxAppVersion) {
    throw new CoreError(
      'DB_NEWER_THAN_APP',
      `Database schema version ${currentVersion} is newer than this app supports (${maxAppVersion}). Update Athanga to open it.`,
    );
  }

  const pending = [...migrations]
    .filter((m) => m.version > currentVersion)
    .sort((a, b) => a.version - b.version);

  if (pending.length === 0) {
    return { fromVersion: currentVersion, toVersion: currentVersion, backupPath: null };
  }

  // Backup existing data before modifying the schema.
  const backupPath =
    currentVersion > 0 ? backupDatabase(db, backupsDir, undefined, `v${currentVersion}`) : null;

  const insertMigration = db.prepare(
    'INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)',
  );

  for (const migration of pending) {
    withTransaction(db, () => {
      db.exec(migration.sql);
      insertMigration.run(migration.version, migration.name, nowIso());
    });
  }

  const toVersion = pending[pending.length - 1]?.version ?? currentVersion;
  return { fromVersion: currentVersion, toVersion, backupPath };
}
