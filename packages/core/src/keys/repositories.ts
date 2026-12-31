import type { DatabaseSync } from 'node:sqlite';
import { newId, nowIso } from '@athanga/shared';
import type {
  KeyGroupRecord,
  LimitDimension,
  LimitReportRecord,
  LimitSource,
  LimitWindow,
} from './types.js';

/** SQLite repository for `key_groups` (AC-1, Migration 9). */
export class KeyGroupsRepo {
  constructor(private readonly db: DatabaseSync) {}

  create(input: {
    providerId: string;
    label: string;
    ownerHint?: string | null | undefined;
    origin: 'auto' | 'manual';
    confirmed: boolean;
  }): KeyGroupRecord {
    const id = newId();
    const createdAt = nowIso();
    this.db
      .prepare(
        `INSERT INTO key_groups (id, provider_id, label, owner_hint, origin, confirmed, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.providerId,
        input.label,
        input.ownerHint ?? null,
        input.origin,
        input.confirmed ? 1 : 0,
        createdAt,
      );
    return this.getById(id)!;
  }

  getById(id: string): KeyGroupRecord | null {
    const r = this.db.prepare('SELECT * FROM key_groups WHERE id = ?').get(id) as unknown as
      | {
          id: string;
          provider_id: string;
          label: string;
          owner_hint: string | null;
          origin: 'auto' | 'manual';
          confirmed: number;
          created_at: string;
        }
      | undefined;
    if (!r) return null;
    return {
      id: r.id,
      providerId: r.provider_id,
      label: r.label,
      ownerHint: r.owner_hint,
      origin: r.origin,
      confirmed: r.confirmed === 1,
      createdAt: r.created_at,
    };
  }

  listByProvider(providerId: string): KeyGroupRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM key_groups WHERE provider_id = ? ORDER BY created_at ASC')
      .all(providerId) as unknown as Array<{
      id: string;
      provider_id: string;
      label: string;
      owner_hint: string | null;
      origin: 'auto' | 'manual';
      confirmed: number;
      created_at: string;
    }>;
    return rows.map((r) => ({
      id: r.id,
      providerId: r.provider_id,
      label: r.label,
      ownerHint: r.owner_hint,
      origin: r.origin,
      confirmed: r.confirmed === 1,
      createdAt: r.created_at,
    }));
  }

  setConfirmed(id: string, confirmed: boolean): void {
    this.db.prepare('UPDATE key_groups SET confirmed = ? WHERE id = ?').run(confirmed ? 1 : 0, id);
  }

  delete(id: string): void {
    this.db.prepare('DELETE FROM key_groups WHERE id = ?').run(id);
  }
}

/** SQLite repository for `limit_reports` (AC-1, Migration 9). */
export class LimitReportsRepo {
  constructor(private readonly db: DatabaseSync) {}

  upsert(input: {
    scopeType: 'key' | 'group';
    scopeId: string;
    providerId: string;
    model: string;
    dimension: LimitDimension;
    window: LimitWindow;
    limitVal: number | null;
    remainingVal: number | null;
    resetsAt: string | null;
    source: LimitSource;
    readAt: string;
    drift: number | null;
  }): LimitReportRecord {
    const id = newId();
    this.db
      .prepare(
        `INSERT INTO limit_reports (
           id, scope_type, scope_id, provider_id, model, dimension, window_kind,
           limit_val, remaining_val, resets_at, source, read_at, drift
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(scope_type, scope_id, provider_id, model, dimension, window_kind) DO UPDATE SET
           limit_val = excluded.limit_val,
           remaining_val = excluded.remaining_val,
           resets_at = excluded.resets_at,
           source = excluded.source,
           read_at = excluded.read_at,
           drift = excluded.drift`,
      )
      .run(
        id,
        input.scopeType,
        input.scopeId,
        input.providerId,
        input.model,
        input.dimension,
        input.window,
        input.limitVal,
        input.remainingVal,
        input.resetsAt,
        input.source,
        input.readAt,
        input.drift,
      );
    return { id, ...input };
  }

  listAll(): LimitReportRecord[] {
    const rows = this.db.prepare('SELECT * FROM limit_reports').all() as unknown as Array<{
      id: string;
      scope_type: 'key' | 'group';
      scope_id: string;
      provider_id: string;
      model: string;
      dimension: LimitDimension;
      window_kind: LimitWindow;
      limit_val: number | null;
      remaining_val: number | null;
      resets_at: string | null;
      source: LimitSource;
      read_at: string;
      drift: number | null;
    }>;
    return rows.map((r) => ({
      id: r.id,
      scopeType: r.scope_type,
      scopeId: r.scope_id,
      providerId: r.provider_id,
      model: r.model,
      dimension: r.dimension,
      window: r.window_kind,
      limitVal: r.limit_val,
      remainingVal: r.remaining_val,
      resetsAt: r.resets_at,
      source: r.source,
      readAt: r.read_at,
      drift: r.drift,
    }));
  }
}
