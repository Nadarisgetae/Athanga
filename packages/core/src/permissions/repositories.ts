import type { DatabaseSync } from 'node:sqlite';
import { newId, nowIso } from '@athanga/shared';
import { CoreError } from '../router.js';
import type {
  ActionSource,
  ApprovalDecision,
  ApprovalKind,
  ApprovalRecord,
  ApprovalStatus,
  AuditLogRecord,
  PermissionEffect,
  PermissionRuleRecord,
  RiskTier,
} from './types.js';

interface RuleRow {
  id: string;
  project_id: string | null;
  risk_tier: RiskTier;
  tool_name: string;
  pattern: string;
  effect: PermissionEffect;
  created_at: string;
}

interface ApprovalRow {
  id: string;
  kind: ApprovalKind;
  status: ApprovalStatus;
  project_id: string | null;
  run_id: string | null;
  tool_name: string;
  risk_tier: RiskTier;
  target: string;
  input_summary: string;
  rule_pattern: string | null;
  decision_note: string | null;
  created_at: string;
  answered_at: string | null;
}

interface AuditRow {
  id: string;
  project_id: string | null;
  run_id: string | null;
  source: ActionSource;
  tool_name: string;
  risk_tier: RiskTier;
  target: string;
  input_summary: string;
  decision: AuditLogRecord['decision'];
  matched_rule_id: string | null;
  reason: string;
  tainted: number;
  created_at: string;
}

function mapRule(r: RuleRow): PermissionRuleRecord {
  return {
    id: r.id,
    projectId: r.project_id,
    riskTier: r.risk_tier,
    toolName: r.tool_name,
    pattern: r.pattern,
    effect: r.effect,
    createdAt: r.created_at,
  };
}

function mapApproval(r: ApprovalRow): ApprovalRecord {
  return {
    id: r.id,
    kind: r.kind,
    status: r.status,
    projectId: r.project_id,
    runId: r.run_id,
    toolName: r.tool_name,
    riskTier: r.risk_tier,
    target: r.target,
    inputSummary: r.input_summary,
    rulePattern: r.rule_pattern,
    decisionNote: r.decision_note,
    createdAt: r.created_at,
    answeredAt: r.answered_at,
  };
}

function mapAudit(r: AuditRow): AuditLogRecord {
  return {
    id: r.id,
    projectId: r.project_id,
    runId: r.run_id,
    source: r.source,
    toolName: r.tool_name,
    riskTier: r.risk_tier,
    target: r.target,
    inputSummary: r.input_summary,
    decision: r.decision,
    matchedRuleId: r.matched_rule_id,
    reason: r.reason,
    tainted: r.tainted === 1,
    createdAt: r.created_at,
  };
}

/** Rules repository stored exclusively in `athanga.db` (never in project files). */
export class PermissionRulesRepo {
  private readonly db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
  }

  add(input: {
    projectId: string | null;
    riskTier: RiskTier;
    toolName: string;
    pattern: string;
    effect: PermissionEffect;
  }): PermissionRuleRecord {
    const id = newId();
    const createdAt = nowIso();
    this.db
      .prepare(
        `INSERT INTO permission_rules (id, project_id, risk_tier, tool_name, pattern, effect, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.projectId,
        input.riskTier,
        input.toolName,
        input.pattern,
        input.effect,
        createdAt,
      );
    return {
      id,
      projectId: input.projectId,
      riskTier: input.riskTier,
      toolName: input.toolName,
      pattern: input.pattern,
      effect: input.effect,
      createdAt,
    };
  }

  list(projectId?: string | null): PermissionRuleRecord[] {
    let rows: RuleRow[];
    if (projectId === undefined) {
      rows = this.db
        .prepare('SELECT * FROM permission_rules ORDER BY created_at DESC')
        .all() as unknown as RuleRow[];
    } else if (projectId === null) {
      rows = this.db
        .prepare('SELECT * FROM permission_rules WHERE project_id IS NULL ORDER BY created_at DESC')
        .all() as unknown as RuleRow[];
    } else {
      rows = this.db
        .prepare(
          'SELECT * FROM permission_rules WHERE project_id = ? OR project_id IS NULL ORDER BY created_at DESC',
        )
        .all(projectId) as unknown as RuleRow[];
    }
    return rows.map(mapRule);
  }

  delete(id: string): boolean {
    const result = this.db.prepare('DELETE FROM permission_rules WHERE id = ?').run(id);
    return result.changes > 0;
  }
}

/** Persistent approvals queue surviving reloads and restarts (F-06). */
export class ApprovalsRepo {
  private readonly db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
  }

  create(input: {
    kind?: ApprovalKind | undefined;
    projectId: string | null;
    runId?: string | null | undefined;
    toolName: string;
    riskTier: RiskTier;
    target: string;
    inputSummary: string;
    rulePattern?: string | null | undefined;
  }): ApprovalRecord {
    const id = newId();
    const createdAt = nowIso();
    const kind = input.kind ?? 'permission';
    const runId = input.runId ?? null;
    const rulePattern = input.rulePattern ?? null;
    this.db
      .prepare(
        `INSERT INTO approvals (id, kind, status, project_id, run_id, tool_name, risk_tier, target, input_summary, rule_pattern, created_at)
         VALUES (?, ?, 'pending', ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        kind,
        input.projectId,
        runId,
        input.toolName,
        input.riskTier,
        input.target,
        input.inputSummary,
        rulePattern,
        createdAt,
      );
    return this.getById(id)!;
  }

  getById(id: string): ApprovalRecord | null {
    const row = this.db.prepare('SELECT * FROM approvals WHERE id = ?').get(id) as
      ApprovalRow | undefined;
    return row ? mapApproval(row) : null;
  }

  list(status: 'pending' | 'all' = 'pending'): ApprovalRecord[] {
    const rows =
      status === 'pending'
        ? (this.db
            .prepare("SELECT * FROM approvals WHERE status = 'pending' ORDER BY created_at ASC")
            .all() as unknown as ApprovalRow[])
        : (this.db
            .prepare('SELECT * FROM approvals ORDER BY created_at DESC LIMIT 200')
            .all() as unknown as ApprovalRow[]);
    return rows.map(mapApproval);
  }

  answer(id: string, decision: ApprovalDecision, note?: string | null): ApprovalRecord {
    const existing = this.getById(id);
    if (!existing) {
      throw new CoreError('NOT_FOUND', `Approval not found: ${id}`);
    }
    if (existing.status !== 'pending') {
      throw new CoreError(
        'INVALID_PARAMS',
        `Approval ${id} was already answered (${existing.status}).`,
      );
    }
    const answeredAt = nowIso();
    this.db
      .prepare('UPDATE approvals SET status = ?, decision_note = ?, answered_at = ? WHERE id = ?')
      .run(decision, note ?? null, answeredAt, id);
    return this.getById(id)!;
  }

  /** Expires all pending approvals linked to a run (on crash recovery or cancel, WP-17 #5). */
  expirePendingByRun(runId: string, note: string): number {
    const res = this.db
      .prepare(
        `UPDATE approvals
         SET status = 'deny', decision_note = ?, answered_at = ?
         WHERE run_id = ? AND status = 'pending'`,
      )
      .run(note, nowIso(), runId);
    return Number(res.changes ?? 0);
  }
}

/** Append-only audit log of every guard decision (M12). */
export class AuditLogRepo {
  private readonly db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
  }

  record(input: {
    projectId: string | null;
    runId: string | null;
    source: ActionSource;
    toolName: string;
    riskTier: RiskTier;
    target: string;
    inputSummary: string;
    decision: AuditLogRecord['decision'];
    matchedRuleId: string | null;
    reason: string;
    tainted: boolean;
  }): AuditLogRecord {
    const id = newId();
    const createdAt = nowIso();
    this.db
      .prepare(
        `INSERT INTO audit_log (id, project_id, run_id, source, tool_name, risk_tier, target, input_summary, decision, matched_rule_id, reason, tainted, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.projectId,
        input.runId,
        input.source,
        input.toolName,
        input.riskTier,
        input.target,
        input.inputSummary,
        input.decision,
        input.matchedRuleId,
        input.reason,
        input.tainted ? 1 : 0,
        createdAt,
      );
    return {
      id,
      projectId: input.projectId,
      runId: input.runId,
      source: input.source,
      toolName: input.toolName,
      riskTier: input.riskTier,
      target: input.target,
      inputSummary: input.inputSummary,
      decision: input.decision,
      matchedRuleId: input.matchedRuleId,
      reason: input.reason,
      tainted: input.tainted,
      createdAt,
    };
  }

  listRecent(limit = 200): AuditLogRecord[] {
    const safeLimit = Math.min(200, Math.max(1, Math.floor(limit)));
    const rows = this.db
      .prepare('SELECT * FROM audit_log ORDER BY created_at DESC, rowid DESC LIMIT ?')
      .all(safeLimit) as unknown as AuditRow[];
    return rows.map(mapAudit);
  }

  query(options: {
    limit?: number | undefined;
    offset?: number | undefined;
    decision?: 'allow' | 'ask' | 'deny' | undefined;
    query?: string | undefined;
  }): { entries: AuditLogRecord[]; hasMore: boolean; nextOffset: number | null } {
    const safeLimit = Math.min(200, Math.max(1, Math.floor(options.limit ?? 200)));
    const safeOffset = Math.max(0, Math.floor(options.offset ?? 0));
    const where: string[] = [];
    const params: Array<string | number> = [];

    if (options.decision) {
      where.push('decision = ?');
      params.push(options.decision);
    }
    const q = (options.query ?? '').trim();
    if (q.length > 0) {
      const pattern = `%${q.replace(/[%_\\]/g, '\\$&')}%`;
      where.push(
        "(tool_name LIKE ? ESCAPE '\\' OR target LIKE ? ESCAPE '\\' OR reason LIKE ? ESCAPE '\\')",
      );
      params.push(pattern, pattern, pattern);
    }

    const whereSql = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
    const rows = this.db
      .prepare(
        `SELECT * FROM audit_log ${whereSql} ORDER BY created_at DESC, rowid DESC LIMIT ? OFFSET ?`,
      )
      .all(...params, safeLimit + 1, safeOffset) as unknown as AuditRow[];

    const hasMore = rows.length > safeLimit;
    const page = hasMore ? rows.slice(0, safeLimit) : rows;
    return {
      entries: page.map(mapAudit),
      hasMore,
      nextOffset: hasMore ? safeOffset + safeLimit : null,
    };
  }
}
