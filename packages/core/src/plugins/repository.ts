import type { DatabaseSync } from 'node:sqlite';
import { newId, nowIso } from '@athanga/shared';
import type {
  PluginCommandMeta,
  PluginInstallRecord,
  PluginInstallStatus,
  PluginSkillMeta,
  PluginSourceKind,
  PluginUnsupportedPart,
  PluginVersionSource,
} from './types.js';

interface PluginInstallRow {
  id: string;
  name: string;
  display_name: string | null;
  version: string;
  version_source: PluginVersionSource;
  description: string;
  content_hash: string;
  approved_hash: string | null;
  install_path: string;
  source_kind: PluginSourceKind;
  source_label: string;
  manifest_json: string;
  skills_json: string;
  commands_json: string;
  agent_files_json: string;
  mcp_server_ids_json: string;
  unsupported_json: string;
  warnings_json: string;
  status: PluginInstallStatus;
  last_error: string | null;
  installed_at: string;
  updated_at: string;
}

function mapRow(r: PluginInstallRow): PluginInstallRecord {
  return {
    id: r.id,
    name: r.name,
    displayName: r.display_name,
    version: r.version,
    versionSource: r.version_source,
    description: r.description,
    contentHash: r.content_hash,
    approvedHash: r.approved_hash,
    installPath: r.install_path,
    sourceKind: r.source_kind,
    sourceLabel: r.source_label,
    manifest: JSON.parse(r.manifest_json) as Record<string, unknown>,
    skills: JSON.parse(r.skills_json) as PluginSkillMeta[],
    commands: JSON.parse(r.commands_json) as PluginCommandMeta[],
    agentFiles: JSON.parse(r.agent_files_json) as string[],
    mcpServerIds: JSON.parse(r.mcp_server_ids_json) as string[],
    unsupportedParts: JSON.parse(r.unsupported_json) as PluginUnsupportedPart[],
    warnings: JSON.parse(r.warnings_json) as string[],
    status: r.status,
    lastError: r.last_error,
    installedAt: r.installed_at,
    updatedAt: r.updated_at,
  };
}

export interface UpsertPluginInstallInput {
  id?: string | undefined;
  name: string;
  displayName: string | null;
  version: string;
  versionSource: PluginVersionSource;
  description: string;
  contentHash: string;
  approvedHash: string | null;
  installPath: string;
  sourceKind: PluginSourceKind;
  sourceLabel: string;
  manifest: Record<string, unknown>;
  skills: PluginSkillMeta[];
  commands: PluginCommandMeta[];
  agentFiles: string[];
  mcpServerIds: string[];
  unsupportedParts: PluginUnsupportedPart[];
  warnings: string[];
  status: PluginInstallStatus;
  lastError: string | null;
}

/** SQLite repository for `plugin_installs` (owner M10, WP-14). */
export class PluginInstallRepo {
  private readonly db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
  }

  upsert(input: UpsertPluginInstallInput): PluginInstallRecord {
    const existing = this.getByName(input.name);
    const now = nowIso();

    if (existing) {
      this.db
        .prepare(
          `UPDATE plugin_installs
           SET display_name = ?, version = ?, version_source = ?, description = ?,
               content_hash = ?, approved_hash = ?, install_path = ?,
               source_kind = ?, source_label = ?, manifest_json = ?,
               skills_json = ?, commands_json = ?, agent_files_json = ?,
               mcp_server_ids_json = ?, unsupported_json = ?, warnings_json = ?,
               status = ?, last_error = ?, updated_at = ?
           WHERE id = ?`,
        )
        .run(
          input.displayName,
          input.version,
          input.versionSource,
          input.description,
          input.contentHash,
          input.approvedHash,
          input.installPath,
          input.sourceKind,
          input.sourceLabel,
          JSON.stringify(input.manifest),
          JSON.stringify(input.skills),
          JSON.stringify(input.commands),
          JSON.stringify(input.agentFiles),
          JSON.stringify(input.mcpServerIds),
          JSON.stringify(input.unsupportedParts),
          JSON.stringify(input.warnings),
          input.status,
          input.lastError,
          now,
          existing.id,
        );
      return this.getById(existing.id)!;
    }

    const id = input.id ?? newId();
    this.db
      .prepare(
        `INSERT INTO plugin_installs (
           id, name, display_name, version, version_source, description,
           content_hash, approved_hash, install_path, source_kind, source_label,
           manifest_json, skills_json, commands_json, agent_files_json,
           mcp_server_ids_json, unsupported_json, warnings_json,
           status, last_error, installed_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.name,
        input.displayName,
        input.version,
        input.versionSource,
        input.description,
        input.contentHash,
        input.approvedHash,
        input.installPath,
        input.sourceKind,
        input.sourceLabel,
        JSON.stringify(input.manifest),
        JSON.stringify(input.skills),
        JSON.stringify(input.commands),
        JSON.stringify(input.agentFiles),
        JSON.stringify(input.mcpServerIds),
        JSON.stringify(input.unsupportedParts),
        JSON.stringify(input.warnings),
        input.status,
        input.lastError,
        now,
        now,
      );
    return this.getById(id)!;
  }

  getById(id: string): PluginInstallRecord | null {
    const row = this.db.prepare('SELECT * FROM plugin_installs WHERE id = ?').get(id) as unknown as
      | PluginInstallRow
      | undefined;
    return row ? mapRow(row) : null;
  }

  getByName(name: string): PluginInstallRecord | null {
    const row = this.db
      .prepare('SELECT * FROM plugin_installs WHERE name = ?')
      .get(name) as unknown as PluginInstallRow | undefined;
    return row ? mapRow(row) : null;
  }

  list(): PluginInstallRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM plugin_installs ORDER BY name ASC')
      .all() as unknown as PluginInstallRow[];
    return rows.map(mapRow);
  }

  updateStatus(id: string, status: PluginInstallStatus, lastError: string | null): void {
    this.db
      .prepare('UPDATE plugin_installs SET status = ?, last_error = ?, updated_at = ? WHERE id = ?')
      .run(status, lastError, nowIso(), id);
  }

  updateMcpServerIds(id: string, mcpServerIds: string[]): void {
    this.db
      .prepare('UPDATE plugin_installs SET mcp_server_ids_json = ?, updated_at = ? WHERE id = ?')
      .run(JSON.stringify(mcpServerIds), nowIso(), id);
  }

  delete(id: string): boolean {
    const res = this.db.prepare('DELETE FROM plugin_installs WHERE id = ?').run(id);
    return Number(res.changes ?? 0) > 0;
  }
}
