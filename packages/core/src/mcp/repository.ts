import type { DatabaseSync } from 'node:sqlite';
import { newId, nowIso } from '@athanga/shared';
import { CoreError } from '../router.js';
import type {
  McpCachedTool,
  McpServerConfig,
  McpServerRecord,
  McpServerState,
  McpTransportKind,
} from './types.js';

interface McpServerRow {
  id: string;
  name: string;
  source: string;
  transport: McpTransportKind;
  config_json: string;
  fingerprint: string;
  approved_fingerprint: string | null;
  state: McpServerState;
  cached_tools_json: string;
  last_error: string | null;
  stderr_tail: string | null;
  allow_loopback_http: number;
  created_at: string;
  updated_at: string;
}

function mapRow(r: McpServerRow): McpServerRecord {
  return {
    id: r.id,
    name: r.name,
    source: r.source,
    transport: r.transport,
    config: JSON.parse(r.config_json) as McpServerConfig,
    fingerprint: r.fingerprint,
    approvedFingerprint: r.approved_fingerprint,
    state: r.state,
    cachedTools: JSON.parse(r.cached_tools_json) as McpCachedTool[],
    lastError: r.last_error,
    stderrTail: r.stderr_tail,
    allowLoopbackHttp: r.allow_loopback_http === 1,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

/** SQLite repository for `mcp_servers` (owner M9, WP-13). */
export class McpServersRepo {
  private readonly db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
  }

  upsert(input: {
    name: string;
    source: string;
    transport: McpTransportKind;
    config: McpServerConfig;
    fingerprint: string;
    allowLoopbackHttp?: boolean | undefined;
  }): McpServerRecord {
    const existing = this.getByName(input.name);
    const now = nowIso();
    const allowLoop = input.allowLoopbackHttp ? 1 : 0;

    if (existing) {
      // If fingerprint changed, approval is automatically invalidated (F-37).
      const stillApproved = existing.approvedFingerprint === input.fingerprint;
      const nextState: McpServerState = stillApproved ? existing.state : 'unapproved';
      const approvedFp = stillApproved ? existing.approvedFingerprint : null;
      this.db
        .prepare(
          `UPDATE mcp_servers
           SET source = ?, transport = ?, config_json = ?, fingerprint = ?, approved_fingerprint = ?, state = ?, allow_loopback_http = ?, updated_at = ?
           WHERE id = ?`,
        )
        .run(
          input.source,
          input.transport,
          JSON.stringify(input.config),
          input.fingerprint,
          approvedFp,
          nextState,
          allowLoop,
          now,
          existing.id,
        );
      return this.getById(existing.id)!;
    }

    const id = newId();
    this.db
      .prepare(
        `INSERT INTO mcp_servers (id, name, source, transport, config_json, fingerprint, approved_fingerprint, state, cached_tools_json, allow_loopback_http, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, NULL, 'unapproved', '[]', ?, ?, ?)`,
      )
      .run(
        id,
        input.name,
        input.source,
        input.transport,
        JSON.stringify(input.config),
        input.fingerprint,
        allowLoop,
        now,
        now,
      );
    return this.getById(id)!;
  }

  getById(id: string): McpServerRecord | null {
    const row = this.db.prepare('SELECT * FROM mcp_servers WHERE id = ?').get(id) as unknown as
      McpServerRow | undefined;
    return row ? mapRow(row) : null;
  }

  getByName(name: string): McpServerRecord | null {
    const row = this.db.prepare('SELECT * FROM mcp_servers WHERE name = ?').get(name) as unknown as
      McpServerRow | undefined;
    return row ? mapRow(row) : null;
  }

  list(): McpServerRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM mcp_servers ORDER BY name ASC')
      .all() as unknown as McpServerRow[];
    return rows.map(mapRow);
  }

  approve(id: string, expectedFingerprint: string): McpServerRecord {
    const existing = this.getById(id);
    if (!existing) {
      throw new CoreError('NOT_FOUND', `MCP server not found: ${id}`);
    }
    if (existing.fingerprint !== expectedFingerprint) {
      throw new CoreError(
        'INVALID_PARAMS',
        'MCP server configuration changed since it was shown. Review the new command/URL and approve again.',
      );
    }
    this.db
      .prepare(
        "UPDATE mcp_servers SET approved_fingerprint = ?, state = 'stopped', updated_at = ? WHERE id = ?",
      )
      .run(expectedFingerprint, nowIso(), id);
    return this.getById(id)!;
  }

  updateRuntime(
    id: string,
    patch: {
      state?: McpServerState | undefined;
      cachedTools?: McpCachedTool[] | undefined;
      lastError?: string | null | undefined;
      stderrTail?: string | null | undefined;
    },
  ): McpServerRecord | null {
    const existing = this.getById(id);
    if (!existing) return null;
    this.db
      .prepare(
        `UPDATE mcp_servers
         SET state = ?, cached_tools_json = ?, last_error = ?, stderr_tail = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(
        patch.state ?? existing.state,
        patch.cachedTools
          ? JSON.stringify(patch.cachedTools)
          : JSON.stringify(existing.cachedTools),
        patch.lastError !== undefined ? patch.lastError : existing.lastError,
        patch.stderrTail !== undefined ? patch.stderrTail : existing.stderrTail,
        nowIso(),
        id,
      );
    return this.getById(id);
  }

  delete(id: string): boolean {
    const result = this.db.prepare('DELETE FROM mcp_servers WHERE id = ?').run(id);
    return result.changes > 0;
  }
}
