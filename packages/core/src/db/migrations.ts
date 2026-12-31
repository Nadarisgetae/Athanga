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
  {
    version: 3,
    name: 'permissions-and-approvals',
    sql: `
      -- Permission rules live exclusively in athanga.db, never in project files (M12, WP-09).
      CREATE TABLE permission_rules (
        id TEXT PRIMARY KEY,
        project_id TEXT NULL REFERENCES projects(id) ON DELETE CASCADE,
        risk_tier TEXT NOT NULL CHECK (risk_tier IN ('read', 'read_secret', 'write', 'execute', 'network', 'mcp', 'plugin')),
        tool_name TEXT NOT NULL,
        pattern TEXT NOT NULL,
        effect TEXT NOT NULL CHECK (effect IN ('allow', 'ask', 'deny')),
        created_at TEXT NOT NULL
      );
      CREATE INDEX idx_permission_rules_project ON permission_rules(project_id, risk_tier);

      -- Pending approvals survive reloads and restarts (F-06).
      -- run_id FK waits for runs table in WP-17.
      CREATE TABLE approvals (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL CHECK (kind IN ('permission', 'plan', 'result')) DEFAULT 'permission',
        status TEXT NOT NULL CHECK (status IN ('pending', 'allow_once', 'allow_always', 'deny')) DEFAULT 'pending',
        project_id TEXT NULL REFERENCES projects(id) ON DELETE CASCADE,
        run_id TEXT NULL,
        tool_name TEXT NOT NULL,
        risk_tier TEXT NOT NULL CHECK (risk_tier IN ('read', 'read_secret', 'write', 'execute', 'network', 'mcp', 'plugin')),
        target TEXT NOT NULL,
        input_summary TEXT NOT NULL,
        rule_pattern TEXT NULL,
        decision_note TEXT NULL,
        created_at TEXT NOT NULL,
        answered_at TEXT NULL
      );
      CREATE INDEX idx_approvals_status ON approvals(status, created_at);

      -- Complete redacted audit log of every guard decision (M12).
      CREATE TABLE audit_log (
        id TEXT PRIMARY KEY,
        project_id TEXT NULL REFERENCES projects(id) ON DELETE SET NULL,
        run_id TEXT NULL,
        source TEXT NOT NULL CHECK (source IN ('agent', 'chat', 'user')),
        tool_name TEXT NOT NULL,
        risk_tier TEXT NOT NULL,
        target TEXT NOT NULL,
        input_summary TEXT NOT NULL,
        decision TEXT NOT NULL CHECK (decision IN ('allow', 'ask', 'deny', 'allow_once', 'allow_always')),
        matched_rule_id TEXT NULL,
        reason TEXT NOT NULL,
        tainted INTEGER NOT NULL CHECK (tainted IN (0, 1)) DEFAULT 0,
        created_at TEXT NOT NULL
      );
      CREATE INDEX idx_audit_log_created_at ON audit_log(created_at);
    `,
  },
  {
    version: 4,
    name: 'scope-rules',
    sql: `
      -- Scope rules owned by M11 (WP-12). Global 'block' cannot be overridden by lower levels.
      CREATE TABLE scope_rules (
        id TEXT PRIMARY KEY,
        level TEXT NOT NULL CHECK (level IN ('global', 'mode', 'project', 'agent', 'thread')),
        scope_id TEXT NOT NULL DEFAULT '',
        target_kind TEXT NOT NULL CHECK (target_kind IN ('tool', 'server', 'plugin')),
        target_id TEXT NOT NULL,
        setting TEXT NOT NULL CHECK (setting IN ('on', 'off', 'inherit', 'block')),
        updated_at TEXT NOT NULL,
        UNIQUE(level, scope_id, target_kind, target_id)
      );
      CREATE INDEX idx_scope_rules_lookup ON scope_rules(level, scope_id);
    `,
  },
  {
    version: 5,
    name: 'mcp-servers',
    sql: `
      -- MCP server configurations & command approval fingerprints (M9, WP-13, F-37).
      -- Secrets are stored as \${NAME} references only; plaintext secrets live exclusively in vault.json.
      CREATE TABLE mcp_servers (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL UNIQUE,
        source TEXT NOT NULL DEFAULT 'global',
        transport TEXT NOT NULL CHECK (transport IN ('stdio', 'http', 'sse')),
        config_json TEXT NOT NULL,
        fingerprint TEXT NOT NULL,
        approved_fingerprint TEXT NULL,
        state TEXT NOT NULL CHECK (state IN ('stopped', 'starting', 'ready', 'needs_login', 'failed', 'unapproved')) DEFAULT 'unapproved',
        cached_tools_json TEXT NOT NULL DEFAULT '[]',
        last_error TEXT NULL,
        stderr_tail TEXT NULL,
        allow_loopback_http INTEGER NOT NULL CHECK (allow_loopback_http IN (0, 1)) DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX idx_mcp_servers_source ON mcp_servers(source);
    `,
  },
  {
    version: 6,
    name: 'plugin_installs',
    sql: `
      CREATE TABLE plugin_installs (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL UNIQUE,
        display_name TEXT NULL,
        version TEXT NOT NULL,
        version_source TEXT NOT NULL CHECK (version_source IN ('manifest', 'content_hash')),
        description TEXT NOT NULL DEFAULT '',
        content_hash TEXT NOT NULL,
        approved_hash TEXT NULL,
        install_path TEXT NOT NULL,
        source_kind TEXT NOT NULL CHECK (source_kind IN ('grant', 'project')),
        source_label TEXT NOT NULL,
        manifest_json TEXT NOT NULL,
        skills_json TEXT NOT NULL DEFAULT '[]',
        commands_json TEXT NOT NULL DEFAULT '[]',
        agent_files_json TEXT NOT NULL DEFAULT '[]',
        mcp_server_ids_json TEXT NOT NULL DEFAULT '[]',
        unsupported_json TEXT NOT NULL DEFAULT '[]',
        warnings_json TEXT NOT NULL DEFAULT '[]',
        status TEXT NOT NULL CHECK (status IN ('installed', 'broken')) DEFAULT 'installed',
        last_error TEXT NULL,
        installed_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX idx_plugin_installs_status ON plugin_installs(status);
    `,
  },
  {
    version: 7,
    name: 'worktrees_and_snapshots',
    sql: `
      CREATE TABLE worktrees (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        label TEXT NULL,
        branch_name TEXT NOT NULL,
        base_branch TEXT NOT NULL,
        root_path TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('active', 'merged', 'discarded', 'missing')) DEFAULT 'active',
        include_uncommitted INTEGER NOT NULL CHECK (include_uncommitted IN (0, 1)) DEFAULT 0,
        include_ignored INTEGER NOT NULL CHECK (include_ignored IN (0, 1)) DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX idx_worktrees_project_id ON worktrees(project_id);

      CREATE TABLE snapshots (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        env_root TEXT NOT NULL,
        store_path TEXT NOT NULL,
        commit_hash TEXT NOT NULL,
        label TEXT NULL,
        kind TEXT NOT NULL CHECK (kind IN ('manual', 'step', 'pre_rollback', 'baseline')) DEFAULT 'manual',
        file_count INTEGER NOT NULL DEFAULT 0,
        total_bytes INTEGER NOT NULL DEFAULT 0,
        skipped_count INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL
      );
      CREATE INDEX idx_snapshots_project_root ON snapshots(project_id, env_root);
    `,
  },
  {
    version: 8,
    name: 'agent_runtime_runs_events_checkpoints',
    sql: `
      CREATE TABLE runs (
        id TEXT PRIMARY KEY,
        parent_run_id TEXT NULL REFERENCES runs(id) ON DELETE SET NULL,
        depth INTEGER NOT NULL DEFAULT 0,
        project_id TEXT NOT NULL,
        env_kind TEXT NOT NULL CHECK (env_kind IN ('direct', 'worktree', 'docker')),
        env_root TEXT NOT NULL,
        worktree_id TEXT NULL,
        agent_spec_json TEXT NOT NULL,
        task_text TEXT NOT NULL,
        state TEXT NOT NULL CHECK (state IN ('queued', 'running', 'waiting_approval', 'paused', 'done', 'failed', 'cancelled')) DEFAULT 'queued',
        pause_reason TEXT NULL CHECK (pause_reason IN ('quota', 'license', 'limit', 'loop', 'user', 'crash', 'auth', 'provider', 'context_limit')),
        pause_detail TEXT NULL,
        retry_at TEXT NULL,
        tainted INTEGER NOT NULL CHECK (tainted IN (0, 1)) DEFAULT 0,
        steps_used INTEGER NOT NULL DEFAULT 0,
        step_budget INTEGER NOT NULL DEFAULT 30,
        tokens_used INTEGER NOT NULL DEFAULT 0,
        requests_used INTEGER NOT NULL DEFAULT 0,
        subagents_spawned INTEGER NOT NULL DEFAULT 0,
        consecutive_failures INTEGER NOT NULL DEFAULT 0,
        loop_warned INTEGER NOT NULL CHECK (loop_warned IN (0, 1)) DEFAULT 0,
        limits_json TEXT NOT NULL DEFAULT '{}',
        closing_claim TEXT NULL,
        error_message TEXT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX idx_runs_project_state ON runs(project_id, state);
      CREATE INDEX idx_runs_parent ON runs(parent_run_id);

      CREATE TABLE run_events (
        id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
        seq INTEGER NOT NULL,
        type TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        UNIQUE(run_id, seq)
      );
      CREATE INDEX idx_run_events_run_seq ON run_events(run_id, seq);

      CREATE TABLE checkpoints (
        id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
        step_index INTEGER NOT NULL,
        snapshot_id TEXT NULL,
        in_flight_tool_id TEXT NULL,
        state_json TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE INDEX idx_checkpoints_run_step ON checkpoints(run_id, step_index);
    `,
  },
  {
    version: 9,
    name: 'ac1_keys_and_limit_tracker',
    sql: `
      -- Purely additive schema changes for AC-1 (usage already has input_tokens & output_tokens!).
      ALTER TABLE usage ADD COLUMN tokens_estimated INTEGER NOT NULL CHECK (tokens_estimated IN (0, 1)) DEFAULT 0;
      ALTER TABLE usage ADD COLUMN request_kind TEXT NOT NULL CHECK (request_kind IN ('chat', 'completion', 'test')) DEFAULT 'chat';

      CREATE TABLE key_groups (
        id TEXT PRIMARY KEY,
        provider_id TEXT NOT NULL,
        label TEXT NOT NULL,
        owner_hint TEXT NULL,
        origin TEXT NOT NULL CHECK (origin IN ('auto', 'manual')) DEFAULT 'manual',
        confirmed INTEGER NOT NULL CHECK (confirmed IN (0, 1)) DEFAULT 1,
        created_at TEXT NOT NULL
      );
      CREATE INDEX idx_key_groups_provider ON key_groups(provider_id);

      ALTER TABLE provider_keys ADD COLUMN group_id TEXT NULL REFERENCES key_groups(id) ON DELETE SET NULL;
      ALTER TABLE provider_keys ADD COLUMN tier TEXT NOT NULL CHECK (tier IN ('free', 'paid', 'unknown')) DEFAULT 'unknown';
      ALTER TABLE provider_keys ADD COLUMN limit_overrides_json TEXT NOT NULL DEFAULT '{}';

      CREATE TABLE limit_reports (
        id TEXT PRIMARY KEY,
        scope_type TEXT NOT NULL CHECK (scope_type IN ('key', 'group')),
        scope_id TEXT NOT NULL,
        provider_id TEXT NOT NULL,
        model TEXT NOT NULL DEFAULT '*',
        dimension TEXT NOT NULL CHECK (dimension IN ('requests', 'tokens_in', 'tokens_out', 'tokens_total', 'money')),
        window_kind TEXT NOT NULL CHECK (window_kind IN ('minute', 'hour', 'day', 'month')),
        limit_val REAL NULL,
        remaining_val REAL NULL,
        resets_at TEXT NULL,
        source TEXT NOT NULL CHECK (source IN ('provider_live', 'provider_endpoint', 'counted', 'user', 'unknown')),
        read_at TEXT NOT NULL,
        drift REAL NULL,
        UNIQUE(scope_type, scope_id, provider_id, model, dimension, window_kind)
      );
      CREATE INDEX idx_limit_reports_scope ON limit_reports(scope_type, scope_id);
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
