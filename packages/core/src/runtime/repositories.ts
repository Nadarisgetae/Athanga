import type { DatabaseSync } from 'node:sqlite';
import { newId, nowIso, type Redactor } from '@athanga/shared';
import {
  MAX_RUN_EVENT_PAYLOAD_BYTES,
  type AgentSpec,
  type CheckpointRecord,
  type EnvironmentKind,
  type PauseReason,
  type RunEventRecord,
  type RunLimits,
  type RunRecord,
  type RunState,
} from './types.js';

interface RunRow {
  id: string;
  parent_run_id: string | null;
  depth: number;
  project_id: string;
  env_kind: EnvironmentKind;
  env_root: string;
  worktree_id: string | null;
  agent_spec_json: string;
  task_text: string;
  state: RunState;
  pause_reason: PauseReason | null;
  pause_detail: string | null;
  retry_at: string | null;
  tainted: number;
  steps_used: number;
  step_budget: number;
  tokens_used: number;
  requests_used: number;
  subagents_spawned: number;
  consecutive_failures: number;
  loop_warned: number;
  limits_json: string;
  closing_claim: string | null;
  error_message: string | null;
  created_at: string;
  updated_at: string;
}

function mapRun(r: RunRow): RunRecord {
  return {
    id: r.id,
    parentRunId: r.parent_run_id,
    depth: r.depth,
    projectId: r.project_id,
    envKind: r.env_kind,
    envRoot: r.env_root,
    worktreeId: r.worktree_id,
    agentSpec: JSON.parse(r.agent_spec_json) as AgentSpec,
    taskText: r.task_text,
    state: r.state,
    pauseReason: r.pause_reason,
    pauseDetail: r.pause_detail,
    retryAt: r.retry_at,
    tainted: r.tainted === 1,
    stepsUsed: r.steps_used,
    stepBudget: r.step_budget,
    tokensUsed: r.tokens_used,
    requestsUsed: r.requests_used,
    subagentsSpawned: r.subagents_spawned,
    consecutiveFailures: r.consecutive_failures,
    loopWarned: r.loop_warned === 1,
    limits: JSON.parse(r.limits_json) as RunLimits,
    closingClaim: r.closing_claim,
    errorMessage: r.error_message,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

/** Recursively redacts strings in JSON-safe event payloads before saving to `run_events`. */
function redactDeep(value: unknown, redactor: Redactor): unknown {
  if (typeof value === 'string') {
    return redactor.redactString(value);
  }
  if (Array.isArray(value)) {
    return value.map((v) => redactDeep(v, redactor));
  }
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = redactDeep(v, redactor);
    }
    return out;
  }
  return value;
}

function serializeCappedPayload(
  payload: Record<string, unknown>,
  redactor: Redactor,
): { json: string; parsed: Record<string, unknown> } {
  const scrubbed = redactDeep(payload, redactor) as Record<string, unknown>;
  const rawJson = JSON.stringify(scrubbed);
  if (Buffer.byteLength(rawJson, 'utf8') <= MAX_RUN_EVENT_PAYLOAD_BYTES) {
    return { json: rawJson, parsed: scrubbed };
  }
  // Truncate large text fields deterministically to fit within 32 KB.
  const trimmed: Record<string, unknown> = { ...scrubbed, _truncated: true };
  for (const key of ['content', 'text', 'output', 'error']) {
    if (typeof trimmed[key] === 'string' && (trimmed[key] as string).length > 8_000) {
      trimmed[key] = `${(trimmed[key] as string).slice(0, 8_000)}\n[...truncated]`;
    }
  }
  let json = JSON.stringify(trimmed);
  if (Buffer.byteLength(json, 'utf8') > MAX_RUN_EVENT_PAYLOAD_BYTES) {
    const minimal: Record<string, unknown> = {
      _truncated: true,
      summary: json.slice(0, 4_000),
    };
    json = JSON.stringify(minimal);
    return { json, parsed: minimal };
  }
  return { json, parsed: trimmed };
}

/** SQLite repository for `runs` (owner `M15`, Migration 8). */
export class RunsRepo {
  constructor(private readonly db: DatabaseSync) {}

  create(input: {
    id?: string | undefined;
    parentRunId?: string | null | undefined;
    depth?: number | undefined;
    projectId: string;
    envKind: EnvironmentKind;
    envRoot: string;
    worktreeId?: string | null | undefined;
    agentSpec: AgentSpec;
    taskText: string;
    stepBudget: number;
    tainted?: boolean | undefined;
    limits?: RunLimits | undefined;
  }): RunRecord {
    const id = input.id ?? newId();
    const now = nowIso();
    this.db
      .prepare(
        `INSERT INTO runs (
           id, parent_run_id, depth, project_id, env_kind, env_root, worktree_id,
           agent_spec_json, task_text, state, tainted, step_budget, limits_json,
           created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.parentRunId ?? null,
        input.depth ?? 0,
        input.projectId,
        input.envKind,
        input.envRoot,
        input.worktreeId ?? null,
        JSON.stringify(input.agentSpec),
        input.taskText,
        input.tainted ? 1 : 0,
        input.stepBudget,
        JSON.stringify(input.limits ?? {}),
        now,
        now,
      );
    return this.getById(id)!;
  }

  getById(id: string): RunRecord | null {
    const row = this.db.prepare('SELECT * FROM runs WHERE id = ?').get(id) as unknown as
      RunRow | undefined;
    return row ? mapRun(row) : null;
  }

  list(projectId?: string | null): RunRecord[] {
    const rows = projectId
      ? (this.db
          .prepare('SELECT * FROM runs WHERE project_id = ? ORDER BY created_at DESC, rowid DESC')
          .all(projectId) as unknown as RunRow[])
      : (this.db
          .prepare('SELECT * FROM runs ORDER BY created_at DESC, rowid DESC')
          .all() as unknown as RunRow[]);
    return rows.map(mapRun);
  }

  listInterrupted(): RunRecord[] {
    const rows = this.db
      .prepare("SELECT * FROM runs WHERE state IN ('running', 'waiting_approval')")
      .all() as unknown as RunRow[];
    return rows.map(mapRun);
  }

  update(
    id: string,
    patch: Partial<{
      state: RunState;
      pauseReason: PauseReason | null;
      pauseDetail: string | null;
      retryAt: string | null;
      tainted: boolean;
      stepsUsed: number;
      stepBudget: number;
      tokensUsed: number;
      requestsUsed: number;
      subagentsSpawned: number;
      consecutiveFailures: number;
      loopWarned: boolean;
      closingClaim: string | null;
      errorMessage: string | null;
    }>,
  ): RunRecord {
    const sets: string[] = ['updated_at = ?'];
    const params: Array<string | number | null> = [nowIso()];

    if (patch.state !== undefined) {
      sets.push('state = ?');
      params.push(patch.state);
    }
    if (patch.pauseReason !== undefined) {
      sets.push('pause_reason = ?');
      params.push(patch.pauseReason);
    }
    if (patch.pauseDetail !== undefined) {
      sets.push('pause_detail = ?');
      params.push(patch.pauseDetail);
    }
    if (patch.retryAt !== undefined) {
      sets.push('retry_at = ?');
      params.push(patch.retryAt);
    }
    if (patch.tainted !== undefined) {
      sets.push('tainted = ?');
      params.push(patch.tainted ? 1 : 0);
    }
    if (patch.stepsUsed !== undefined) {
      sets.push('steps_used = ?');
      params.push(patch.stepsUsed);
    }
    if (patch.stepBudget !== undefined) {
      sets.push('step_budget = ?');
      params.push(patch.stepBudget);
    }
    if (patch.tokensUsed !== undefined) {
      sets.push('tokens_used = ?');
      params.push(patch.tokensUsed);
    }
    if (patch.requestsUsed !== undefined) {
      sets.push('requests_used = ?');
      params.push(patch.requestsUsed);
    }
    if (patch.subagentsSpawned !== undefined) {
      sets.push('subagents_spawned = ?');
      params.push(patch.subagentsSpawned);
    }
    if (patch.consecutiveFailures !== undefined) {
      sets.push('consecutive_failures = ?');
      params.push(patch.consecutiveFailures);
    }
    if (patch.loopWarned !== undefined) {
      sets.push('loop_warned = ?');
      params.push(patch.loopWarned ? 1 : 0);
    }
    if (patch.closingClaim !== undefined) {
      sets.push('closing_claim = ?');
      params.push(patch.closingClaim);
    }
    if (patch.errorMessage !== undefined) {
      sets.push('error_message = ?');
      params.push(patch.errorMessage);
    }

    params.push(id);
    this.db.prepare(`UPDATE runs SET ${sets.join(', ')} WHERE id = ?`).run(...params);
    return this.getById(id)!;
  }
}

/** SQLite repository for `run_events` with monotonic `seq` + redaction + 32 KB cap. */
export class RunEventsRepo {
  constructor(
    private readonly db: DatabaseSync,
    private readonly redactor: Redactor,
  ) {}

  append(runId: string, type: string, payload: Record<string, unknown>): RunEventRecord {
    const seqRow = this.db
      .prepare('SELECT COALESCE(MAX(seq), 0) AS max_seq FROM run_events WHERE run_id = ?')
      .get(runId) as { max_seq: number } | undefined;
    const seq = Number(seqRow?.max_seq ?? 0) + 1;
    const id = newId();
    const createdAt = nowIso();
    const { json, parsed } = serializeCappedPayload(payload, this.redactor);
    this.db
      .prepare(
        `INSERT INTO run_events (id, run_id, seq, type, payload_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(id, runId, seq, type, json, createdAt);
    return { id, runId, seq, type, payload: parsed, createdAt };
  }

  replayAfter(runId: string, afterSeq = 0): RunEventRecord[] {
    const rows = this.db
      .prepare(
        'SELECT id, run_id, seq, type, payload_json, created_at FROM run_events WHERE run_id = ? AND seq > ? ORDER BY seq ASC',
      )
      .all(runId, Math.max(0, Math.floor(afterSeq))) as unknown as Array<{
      id: string;
      run_id: string;
      seq: number;
      type: string;
      payload_json: string;
      created_at: string;
    }>;
    return rows.map((r) => ({
      id: r.id,
      runId: r.run_id,
      seq: r.seq,
      type: r.type,
      payload: JSON.parse(r.payload_json) as Record<string, unknown>,
      createdAt: r.created_at,
    }));
  }
}

/** SQLite repository for `checkpoints` storing `snapshot_id` + `in_flight_tool_id` (`F-26`). */
export class CheckpointsRepo {
  constructor(private readonly db: DatabaseSync) {}

  create(input: {
    runId: string;
    stepIndex: number;
    snapshotId?: string | null | undefined;
    inFlightToolId?: string | null | undefined;
    state: Record<string, unknown>;
  }): CheckpointRecord {
    const id = newId();
    const createdAt = nowIso();
    this.db
      .prepare(
        `INSERT INTO checkpoints (id, run_id, step_index, snapshot_id, in_flight_tool_id, state_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.runId,
        input.stepIndex,
        input.snapshotId ?? null,
        input.inFlightToolId ?? null,
        JSON.stringify(input.state),
        createdAt,
      );
    return {
      id,
      runId: input.runId,
      stepIndex: input.stepIndex,
      snapshotId: input.snapshotId ?? null,
      inFlightToolId: input.inFlightToolId ?? null,
      state: input.state,
      createdAt,
    };
  }

  latestForRun(runId: string): CheckpointRecord | null {
    const row = this.db
      .prepare(
        'SELECT * FROM checkpoints WHERE run_id = ? ORDER BY step_index DESC, created_at DESC, rowid DESC LIMIT 1',
      )
      .get(runId) as unknown as
      | {
          id: string;
          run_id: string;
          step_index: number;
          snapshot_id: string | null;
          in_flight_tool_id: string | null;
          state_json: string;
          created_at: string;
        }
      | undefined;
    if (!row) return null;
    return {
      id: row.id,
      runId: row.run_id,
      stepIndex: row.step_index,
      snapshotId: row.snapshot_id,
      inFlightToolId: row.in_flight_tool_id,
      state: JSON.parse(row.state_json) as Record<string, unknown>,
      createdAt: row.created_at,
    };
  }

  clearInFlight(checkpointId: string): void {
    this.db
      .prepare('UPDATE checkpoints SET in_flight_tool_id = NULL WHERE id = ?')
      .run(checkpointId);
  }

  listByRun(runId: string): CheckpointRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM checkpoints WHERE run_id = ? ORDER BY step_index ASC, created_at ASC')
      .all(runId) as unknown as Array<{
      id: string;
      run_id: string;
      step_index: number;
      snapshot_id: string | null;
      in_flight_tool_id: string | null;
      state_json: string;
      created_at: string;
    }>;
    return rows.map((row) => ({
      id: row.id,
      runId: row.run_id,
      stepIndex: row.step_index,
      snapshotId: row.snapshot_id,
      inFlightToolId: row.in_flight_tool_id,
      state: JSON.parse(row.state_json) as Record<string, unknown>,
      createdAt: row.created_at,
    }));
  }
}
