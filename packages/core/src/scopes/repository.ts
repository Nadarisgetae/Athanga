import type { DatabaseSync } from 'node:sqlite';
import { newId, nowIso } from '@athanga/shared';
import type { ScopeLevel, ScopeRuleRecord, ScopeRuleSetting, ScopeTargetKind } from './types.js';

interface ScopeRuleRow {
  id: string;
  level: ScopeLevel;
  scope_id: string;
  target_kind: ScopeTargetKind;
  target_id: string;
  setting: ScopeRuleSetting;
  updated_at: string;
}

function mapRow(r: ScopeRuleRow): ScopeRuleRecord {
  return {
    id: r.id,
    level: r.level,
    scopeId: r.scope_id,
    targetKind: r.target_kind,
    targetId: r.target_id,
    setting: r.setting,
    updatedAt: r.updated_at,
  };
}

/** SQLite repository for `scope_rules` (owned by M11, WP-12). */
export class ScopeRulesRepo {
  private readonly db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
  }

  upsert(input: {
    level: ScopeLevel;
    scopeId?: string | undefined;
    targetKind: ScopeTargetKind;
    targetId: string;
    setting: ScopeRuleSetting;
  }): ScopeRuleRecord {
    const id = newId();
    const scopeId = input.level === 'global' ? '' : (input.scopeId ?? '');
    const updatedAt = nowIso();
    this.db
      .prepare(
        `INSERT INTO scope_rules (id, level, scope_id, target_kind, target_id, setting, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(level, scope_id, target_kind, target_id) DO UPDATE SET
           setting = excluded.setting,
           updated_at = excluded.updated_at`,
      )
      .run(id, input.level, scopeId, input.targetKind, input.targetId, input.setting, updatedAt);

    const row = this.db
      .prepare(
        `SELECT * FROM scope_rules
         WHERE level = ? AND scope_id = ? AND target_kind = ? AND target_id = ?`,
      )
      .get(input.level, scopeId, input.targetKind, input.targetId) as unknown as ScopeRuleRow;
    return mapRow(row);
  }

  list(filter?: {
    level?: ScopeLevel | undefined;
    scopeId?: string | undefined;
  }): ScopeRuleRecord[] {
    if (filter?.level && filter.scopeId !== undefined) {
      const rows = this.db
        .prepare(
          'SELECT * FROM scope_rules WHERE level = ? AND scope_id = ? ORDER BY target_kind, target_id',
        )
        .all(filter.level, filter.scopeId) as unknown as ScopeRuleRow[];
      return rows.map(mapRow);
    }
    if (filter?.level) {
      const rows = this.db
        .prepare(
          'SELECT * FROM scope_rules WHERE level = ? ORDER BY scope_id, target_kind, target_id',
        )
        .all(filter.level) as unknown as ScopeRuleRow[];
      return rows.map(mapRow);
    }
    const rows = this.db
      .prepare('SELECT * FROM scope_rules ORDER BY level, scope_id, target_kind, target_id')
      .all() as unknown as ScopeRuleRow[];
    return rows.map(mapRow);
  }

  delete(id: string): boolean {
    const result = this.db.prepare('DELETE FROM scope_rules WHERE id = ?').run(id);
    return result.changes > 0;
  }
}
