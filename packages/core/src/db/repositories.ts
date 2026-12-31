import { unlinkSync } from 'node:fs';
import { isAbsolute, relative, resolve } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { newId, nowIso } from '@athanga/shared';
import { z } from 'zod';
import { CoreError } from '../router.js';
import { withTransaction } from './database.js';

export const threadModeSchema = z.enum(['chat', 'ide', 'agent']);
export type ThreadMode = z.infer<typeof threadModeSchema>;

export const messageRoleSchema = z.enum(['system', 'user', 'assistant', 'tool']);
export type MessageRole = z.infer<typeof messageRoleSchema>;

export const messageStatusSchema = z.enum(['streaming', 'done', 'cancelled', 'failed']);
export type MessageStatus = z.infer<typeof messageStatusSchema>;

export const messagePartSchema = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('text'), text: z.string() }),
  z.strictObject({
    type: z.literal('image'),
    path: z.string().min(1),
    mimeType: z.string().min(1),
  }),
  z.strictObject({
    type: z.literal('toolCall'),
    id: z.string().min(1),
    name: z.string().min(1),
    input: z.unknown(),
  }),
  z.strictObject({
    type: z.literal('toolResult'),
    id: z.string().min(1),
    content: z.string(),
    untrusted: z.boolean(),
  }),
]);
export type MessagePart = z.infer<typeof messagePartSchema>;

export interface ThreadRecord {
  id: string;
  title: string;
  mode: ThreadMode;
  projectId: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface MessageRecord {
  id: string;
  threadId: string;
  role: MessageRole;
  parts: MessagePart[];
  model: string | null;
  status: MessageStatus;
  createdAt: string;
  updatedAt: string;
}

/**
 * Explicit cleanup checklist when permanently deleting a thread (F-36).
 * Agent `runs` are NOT deleted.
 */
export const DELETE_THREAD_CLEANUP = ['messages', 'summaries', 'attachments'] as const;

interface ThreadRow {
  id: string;
  title: string;
  mode: ThreadMode;
  project_id: string | null;
  created_at: string;
  updated_at: string;
}

interface MessageRow {
  id: string;
  thread_id: string;
  role: MessageRole;
  parts_json: string;
  model: string | null;
  status: MessageStatus;
  created_at: string;
  updated_at: string;
}

function mapThread(row: ThreadRow): ThreadRecord {
  return {
    id: row.id,
    title: row.title,
    mode: row.mode,
    projectId: row.project_id,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapMessage(row: MessageRow): MessageRecord {
  return {
    id: row.id,
    threadId: row.thread_id,
    role: row.role,
    parts: JSON.parse(row.parts_json) as MessagePart[],
    model: row.model,
    status: row.status,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function safeUnlinkAttachment(attachmentsDir: string, storedPath: string): void {
  const root = resolve(attachmentsDir);
  const candidate = isAbsolute(storedPath) ? resolve(storedPath) : resolve(root, storedPath);
  const rel = relative(root, candidate);
  if (rel.length === 0 || rel.startsWith('..') || isAbsolute(rel)) {
    return;
  }
  try {
    unlinkSync(candidate);
  } catch {
    // Missing or already-deleted attachment files are safe to ignore.
  }
}

export class SettingsRepo {
  private readonly db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
  }

  get(key: string): unknown | null {
    const row = this.db.prepare('SELECT value_json FROM settings WHERE key = ?').get(key) as
      { value_json: string } | undefined;
    if (!row) {
      return null;
    }
    return JSON.parse(row.value_json) as unknown;
  }

  set(key: string, value: unknown): void {
    const now = nowIso();
    this.db
      .prepare(
        `INSERT INTO settings (key, value_json, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
      )
      .run(key, JSON.stringify(value), now);
  }
}

export class ThreadsRepo {
  private readonly db: DatabaseSync;
  private readonly attachmentsDir: string;

  constructor(db: DatabaseSync, attachmentsDir: string) {
    this.db = db;
    this.attachmentsDir = attachmentsDir;
  }

  create(input: {
    title: string;
    mode?: ThreadMode | undefined;
    projectId?: string | null | undefined;
  }): ThreadRecord {
    const id = newId();
    const now = nowIso();
    const mode: ThreadMode = input.mode ?? 'chat';
    const projectId = input.projectId ?? null;
    this.db
      .prepare(
        `INSERT INTO threads (id, title, mode, project_id, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(id, input.title, mode, projectId, now, now);
    return { id, title: input.title, mode, projectId, createdAt: now, updatedAt: now };
  }

  getById(id: string): ThreadRecord | null {
    const row = this.db.prepare('SELECT * FROM threads WHERE id = ?').get(id) as
      ThreadRow | undefined;
    return row ? mapThread(row) : null;
  }

  list(projectId?: string | null): ThreadRecord[] {
    let rows: ThreadRow[];
    if (projectId === undefined) {
      rows = this.db
        .prepare('SELECT * FROM threads ORDER BY updated_at DESC, created_at DESC')
        .all() as unknown as ThreadRow[];
    } else if (projectId === null) {
      rows = this.db
        .prepare(
          'SELECT * FROM threads WHERE project_id IS NULL ORDER BY updated_at DESC, created_at DESC',
        )
        .all() as unknown as ThreadRow[];
    } else {
      rows = this.db
        .prepare(
          'SELECT * FROM threads WHERE project_id = ? ORDER BY updated_at DESC, created_at DESC',
        )
        .all(projectId) as unknown as ThreadRow[];
    }
    return rows.map(mapThread);
  }

  rename(id: string, title: string): ThreadRecord {
    const now = nowIso();
    const result = this.db
      .prepare('UPDATE threads SET title = ?, updated_at = ? WHERE id = ?')
      .run(title, now, id);
    if (result.changes === 0) {
      throw new CoreError('NOT_FOUND', `Thread not found: ${id}`);
    }
    const updated = this.getById(id);
    if (!updated) {
      throw new CoreError('NOT_FOUND', `Thread not found: ${id}`);
    }
    return updated;
  }

  /** Permanently deletes a thread, cascading messages and cleaning up attachment files (F-36). */
  delete(id: string): void {
    const attachmentPaths: string[] = [];

    withTransaction(this.db, () => {
      const msgRows = this.db
        .prepare('SELECT parts_json FROM messages WHERE thread_id = ?')
        .all(id) as unknown as Array<{ parts_json: string }>;

      for (const row of msgRows) {
        try {
          const parts = JSON.parse(row.parts_json) as MessagePart[];
          for (const part of parts) {
            if (part.type === 'image') {
              attachmentPaths.push(part.path);
            }
          }
        } catch {
          // Ignore malformed JSON during cleanup.
        }
      }

      const deleted = this.db.prepare('DELETE FROM threads WHERE id = ?').run(id);
      if (deleted.changes === 0) {
        throw new CoreError('NOT_FOUND', `Thread not found: ${id}`);
      }
    });

    for (const filePath of attachmentPaths) {
      safeUnlinkAttachment(this.attachmentsDir, filePath);
    }
  }
}

/**
 * Internal-only message repository (never exposed as UI write RPCs so the renderer
 * cannot forge a model reply).
 */
export class MessagesRepo {
  private readonly db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
  }

  listByThread(threadId: string): MessageRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM messages WHERE thread_id = ? ORDER BY created_at ASC, id ASC')
      .all(threadId) as unknown as MessageRow[];
    return rows.map(mapMessage);
  }

  getById(id: string): MessageRecord | null {
    const row = this.db.prepare('SELECT * FROM messages WHERE id = ?').get(id) as
      MessageRow | undefined;
    return row ? mapMessage(row) : null;
  }

  /**
   * Deletes `fromMessageId` and every message after it in the same thread (used by regenerate &
   * edit-and-resend). Invalidates any summary covering deleted messages and removes safe
   * attachment files inside `attachmentsDir`.
   */
  deleteFrom(threadId: string, fromMessageId: string, attachmentsDir?: string): number {
    const attachmentPaths: string[] = [];
    let removedCount = 0;

    withTransaction(this.db, () => {
      const all = this.listByThread(threadId);
      const startIndex = all.findIndex((m) => m.id === fromMessageId);
      if (startIndex < 0) {
        throw new CoreError('NOT_FOUND', `Message not found: ${fromMessageId}`);
      }
      const toDelete = all.slice(startIndex);
      removedCount = toDelete.length;

      const delStmt = this.db.prepare('DELETE FROM messages WHERE id = ?');
      for (const msg of toDelete) {
        for (const part of msg.parts) {
          if (part.type === 'image') {
            attachmentPaths.push(part.path);
          }
        }
        delStmt.run(msg.id);
      }

      // Immediately discard cached summary if any deleted message falls inside its range.
      const summaryRow = this.db
        .prepare('SELECT covered_count FROM summaries WHERE thread_id = ?')
        .get(threadId) as { covered_count: number } | undefined;
      if (summaryRow && Number(summaryRow.covered_count) > startIndex) {
        this.db.prepare('DELETE FROM summaries WHERE thread_id = ?').run(threadId);
      }

      this.db.prepare('UPDATE threads SET updated_at = ? WHERE id = ?').run(nowIso(), threadId);
    });

    if (attachmentsDir) {
      for (const filePath of attachmentPaths) {
        safeUnlinkAttachment(attachmentsDir, filePath);
      }
    }

    return removedCount;
  }

  appendUserMessage(threadId: string, parts: MessagePart[]): MessageRecord {
    return this.insert(threadId, 'user', parts, null, 'done');
  }

  createStreamingAssistantMessage(threadId: string, model: string | null): MessageRecord {
    return this.insert(threadId, 'assistant', [], model, 'streaming');
  }

  updateAssistantParts(messageId: string, parts: MessagePart[]): void {
    const now = nowIso();
    this.db
      .prepare('UPDATE messages SET parts_json = ?, updated_at = ? WHERE id = ?')
      .run(JSON.stringify(parts), now, messageId);
  }

  /** Clears partial text when the gateway emits a `reset` event during retry (F-13). */
  resetAssistantParts(messageId: string): void {
    this.updateAssistantParts(messageId, []);
  }

  finalizeMessage(
    messageId: string,
    status: Exclude<MessageStatus, 'streaming'>,
    parts?: MessagePart[],
    model?: string | null,
  ): void {
    const now = nowIso();
    if (parts !== undefined && model !== undefined) {
      this.db
        .prepare(
          'UPDATE messages SET parts_json = ?, status = ?, model = ?, updated_at = ? WHERE id = ?',
        )
        .run(JSON.stringify(parts), status, model, now, messageId);
      return;
    }
    if (parts !== undefined) {
      this.db
        .prepare('UPDATE messages SET parts_json = ?, status = ?, updated_at = ? WHERE id = ?')
        .run(JSON.stringify(parts), status, now, messageId);
      return;
    }
    if (model !== undefined) {
      this.db
        .prepare('UPDATE messages SET status = ?, model = ?, updated_at = ? WHERE id = ?')
        .run(status, model, now, messageId);
      return;
    }
    this.db
      .prepare('UPDATE messages SET status = ?, updated_at = ? WHERE id = ?')
      .run(status, now, messageId);
  }

  setModel(messageId: string, model: string): void {
    this.db
      .prepare('UPDATE messages SET model = ?, updated_at = ? WHERE id = ?')
      .run(model, nowIso(), messageId);
  }

  /** Marks any leftover `streaming` replies from a prior crash as `failed` on startup (F-34). */
  recoverInterruptedStreaming(): number {
    const now = nowIso();
    const result = this.db
      .prepare("UPDATE messages SET status = 'failed', updated_at = ? WHERE status = 'streaming'")
      .run(now);
    return Number(result.changes);
  }

  private insert(
    threadId: string,
    role: MessageRole,
    parts: MessagePart[],
    model: string | null,
    status: MessageStatus,
  ): MessageRecord {
    const id = newId();
    const now = nowIso();
    withTransaction(this.db, () => {
      this.db
        .prepare(
          `INSERT INTO messages (id, thread_id, role, parts_json, model, status, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(id, threadId, role, JSON.stringify(parts), model, status, now, now);
      this.db.prepare('UPDATE threads SET updated_at = ? WHERE id = ?').run(now, threadId);
    });
    return { id, threadId, role, parts, model, status, createdAt: now, updatedAt: now };
  }
}

import type { KeyTier, ManualLimitOverride, RequestKind } from '../keys/types.js';

export const providerKeyPurposeSchema = z.enum(['chat', 'completion']);
export type ProviderKeyPurpose = z.infer<typeof providerKeyPurposeSchema>;

export interface ProviderKeyRecord {
  id: string;
  providerId: string;
  label: string;
  last4: string;
  purposes: ProviderKeyPurpose[];
  enabled: boolean;
  sortOrder: number;
  createdAt: string;
  groupId: string | null;
  tier: KeyTier;
  limitOverrides: ManualLimitOverride[];
}

interface ProviderKeyRow {
  id: string;
  provider_id: string;
  label: string;
  last4: string;
  purposes_json: string;
  enabled: number;
  sort_order: number;
  created_at: string;
  group_id?: string | null;
  tier?: KeyTier;
  limit_overrides_json?: string;
}

function parseLimitOverrides(raw: string | undefined): ManualLimitOverride[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as ManualLimitOverride[]) : [];
  } catch {
    return [];
  }
}

function mapProviderKey(row: ProviderKeyRow): ProviderKeyRecord {
  return {
    id: row.id,
    providerId: row.provider_id,
    label: row.label,
    last4: row.last4,
    purposes: JSON.parse(row.purposes_json) as ProviderKeyPurpose[],
    enabled: row.enabled === 1,
    sortOrder: row.sort_order,
    createdAt: row.created_at,
    groupId: row.group_id ?? null,
    tier: row.tier ?? 'unknown',
    limitOverrides: parseLimitOverrides(row.limit_overrides_json),
  };
}

/**
 * Metadata-only repository for `provider_keys` (M4).
 * Encrypted secret blobs live exclusively in `vault.json`.
 */
export class ProviderKeysRepo {
  private readonly db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
  }

  /** Ensures a placeholder `providers` row exists until full provider CRUD arrives in WP-05. */
  ensureProvider(providerId: string): void {
    const now = nowIso();
    this.db
      .prepare(
        `INSERT OR IGNORE INTO providers (id, name, format, base_url, enabled, config_json, created_at, updated_at)
         VALUES (?, ?, 'openai-compatible', '', 1, '{}', ?, ?)`,
      )
      .run(providerId, providerId, now, now);
  }

  insert(input: {
    id?: string | undefined;
    providerId: string;
    label: string;
    last4: string;
    purposes: ProviderKeyPurpose[];
  }): ProviderKeyRecord {
    const id = input.id ?? newId();
    const createdAt = nowIso();
    let sortOrder = 0;

    withTransaction(this.db, () => {
      this.ensureProvider(input.providerId);
      const maxRow = this.db
        .prepare('SELECT COALESCE(MAX(sort_order), -1) AS max_order FROM provider_keys')
        .get() as { max_order: number } | undefined;
      sortOrder = Number(maxRow?.max_order ?? -1) + 1;

      this.db
        .prepare(
          `INSERT INTO provider_keys (id, provider_id, label, last4, purposes_json, enabled, sort_order, created_at)
           VALUES (?, ?, ?, ?, ?, 1, ?, ?)`,
        )
        .run(
          id,
          input.providerId,
          input.label,
          input.last4,
          JSON.stringify(input.purposes),
          sortOrder,
          createdAt,
        );
    });

    return {
      id,
      providerId: input.providerId,
      label: input.label,
      last4: input.last4,
      purposes: [...input.purposes],
      enabled: true,
      sortOrder,
      createdAt,
      groupId: null,
      tier: 'unknown',
      limitOverrides: [],
    };
  }

  list(): ProviderKeyRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM provider_keys ORDER BY sort_order ASC, created_at ASC')
      .all() as unknown as ProviderKeyRow[];
    return rows.map(mapProviderKey);
  }

  getById(id: string): ProviderKeyRecord | null {
    const row = this.db.prepare('SELECT * FROM provider_keys WHERE id = ?').get(id) as
      ProviderKeyRow | undefined;
    return row ? mapProviderKey(row) : null;
  }

  delete(id: string): boolean {
    const result = this.db.prepare('DELETE FROM provider_keys WHERE id = ?').run(id);
    return result.changes > 0;
  }

  setEnabled(id: string, enabled: boolean): boolean {
    const result = this.db
      .prepare('UPDATE provider_keys SET enabled = ? WHERE id = ?')
      .run(enabled ? 1 : 0, id);
    return result.changes > 0;
  }

  reorder(orderedIds: readonly string[]): void {
    withTransaction(this.db, () => {
      const stmt = this.db.prepare('UPDATE provider_keys SET sort_order = ? WHERE id = ?');
      for (let i = 0; i < orderedIds.length; i += 1) {
        const keyId = orderedIds[i];
        if (keyId) {
          stmt.run(i, keyId);
        }
      }
    });
  }

  setGroup(id: string, groupId: string | null): boolean {
    const result = this.db
      .prepare('UPDATE provider_keys SET group_id = ? WHERE id = ?')
      .run(groupId, id);
    return result.changes > 0;
  }

  setTier(id: string, tier: KeyTier): boolean {
    const result = this.db.prepare('UPDATE provider_keys SET tier = ? WHERE id = ?').run(tier, id);
    return result.changes > 0;
  }

  setLimitOverrides(id: string, overrides: ManualLimitOverride[]): boolean {
    const result = this.db
      .prepare('UPDATE provider_keys SET limit_overrides_json = ? WHERE id = ?')
      .run(JSON.stringify(overrides), id);
    return result.changes > 0;
  }

  clearAll(): void {
    this.db.prepare('DELETE FROM provider_keys').run();
  }
}

export interface ProviderRecord {
  id: string;
  name: string;
  format: string;
  baseUrl: string;
  enabled: boolean;
  config: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
}

interface ProviderRow {
  id: string;
  name: string;
  format: string;
  base_url: string;
  enabled: number;
  config_json: string;
  created_at: string;
  updated_at: string;
}

function mapProvider(row: ProviderRow): ProviderRecord {
  return {
    id: row.id,
    name: row.name,
    format: row.format,
    baseUrl: row.base_url,
    enabled: row.enabled === 1,
    config: JSON.parse(row.config_json) as Record<string, unknown>,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/** Repository for provider definitions including user-added custom providers (M5). */
export class ProvidersRepo {
  private readonly db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
  }

  upsert(input: {
    id: string;
    name: string;
    format: string;
    baseUrl: string;
    enabled?: boolean | undefined;
    config?: Record<string, unknown> | undefined;
  }): ProviderRecord {
    const now = nowIso();
    const enabled = input.enabled === false ? 0 : 1;
    const configJson = JSON.stringify(input.config ?? {});
    this.db
      .prepare(
        `INSERT INTO providers (id, name, format, base_url, enabled, config_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           name = excluded.name,
           format = excluded.format,
           base_url = excluded.base_url,
           enabled = excluded.enabled,
           config_json = excluded.config_json,
           updated_at = excluded.updated_at`,
      )
      .run(input.id, input.name, input.format, input.baseUrl, enabled, configJson, now, now);
    return this.getById(input.id)!;
  }

  getById(id: string): ProviderRecord | null {
    const row = this.db.prepare('SELECT * FROM providers WHERE id = ?').get(id) as
      ProviderRow | undefined;
    return row ? mapProvider(row) : null;
  }

  list(): ProviderRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM providers ORDER BY name ASC, id ASC')
      .all() as unknown as ProviderRow[];
    return rows.map(mapProvider);
  }

  delete(id: string): boolean {
    const result = this.db.prepare('DELETE FROM providers WHERE id = ?').run(id);
    return result.changes > 0;
  }
}

export interface UsageRecord {
  id: string;
  keyId: string | null;
  providerId: string;
  model: string;
  inputTokens: number;
  outputTokens: number;
  attempt: number;
  outcome: string;
  latencyMs: number;
  tokensEstimated: boolean;
  requestKind: RequestKind;
  createdAt: string;
}

interface UsageRow {
  id: string;
  key_id: string | null;
  provider_id: string;
  model: string;
  input_tokens: number;
  output_tokens: number;
  attempt: number;
  outcome: string;
  latency_ms: number;
  tokens_estimated?: number;
  request_kind?: RequestKind;
  created_at: string;
}

function mapUsage(row: UsageRow): UsageRecord {
  return {
    id: row.id,
    keyId: row.key_id,
    providerId: row.provider_id,
    model: row.model,
    inputTokens: row.input_tokens,
    outputTokens: row.output_tokens,
    attempt: row.attempt,
    outcome: row.outcome,
    latencyMs: row.latency_ms,
    tokensEstimated: row.tokens_estimated === 1,
    requestKind: row.request_kind ?? 'chat',
    createdAt: row.created_at,
  };
}

/** Usage ledger repository recording every gateway attempt including failures (F-35). */
export class UsageRepo {
  private readonly db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
  }

  record(input: {
    keyId: string | null;
    providerId: string;
    model: string;
    inputTokens: number;
    outputTokens: number;
    attempt: number;
    outcome: string;
    latencyMs: number;
    tokensEstimated?: boolean | undefined;
    requestKind?: RequestKind | undefined;
  }): UsageRecord {
    const id = newId();
    const createdAt = nowIso();
    const tokensEstimated = input.tokensEstimated ? 1 : 0;
    const requestKind: RequestKind = input.requestKind ?? 'chat';
    this.db
      .prepare(
        `INSERT INTO usage (id, key_id, provider_id, model, input_tokens, output_tokens, attempt, outcome, latency_ms, tokens_estimated, request_kind, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.keyId,
        input.providerId,
        input.model,
        Math.max(0, Math.floor(input.inputTokens)),
        Math.max(0, Math.floor(input.outputTokens)),
        Math.max(1, Math.floor(input.attempt)),
        input.outcome,
        Math.max(0, Math.floor(input.latencyMs)),
        tokensEstimated,
        requestKind,
        createdAt,
      );
    return {
      id,
      keyId: input.keyId,
      providerId: input.providerId,
      model: input.model,
      inputTokens: Math.max(0, Math.floor(input.inputTokens)),
      outputTokens: Math.max(0, Math.floor(input.outputTokens)),
      attempt: Math.max(1, Math.floor(input.attempt)),
      outcome: input.outcome,
      latencyMs: Math.max(0, Math.floor(input.latencyMs)),
      tokensEstimated: tokensEstimated === 1,
      requestKind,
      createdAt,
    };
  }

  /** Sums requests & tokens used per key since `sinceIso` (for quota ranking & status). */
  summarizeByKeySince(
    sinceIso: string,
  ): Array<{ keyId: string; requests: number; tokens: number }> {
    const rows = this.db
      .prepare(
        `SELECT key_id AS keyId,
                COUNT(*) AS requests,
                COALESCE(SUM(input_tokens + output_tokens), 0) AS tokens
         FROM usage
         WHERE key_id IS NOT NULL AND created_at >= ?
         GROUP BY key_id`,
      )
      .all(sinceIso) as unknown as Array<{ keyId: string; requests: number; tokens: number }>;
    return rows.map((r) => ({
      keyId: r.keyId,
      requests: Number(r.requests),
      tokens: Number(r.tokens),
    }));
  }

  listRecent(limit = 100): UsageRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM usage ORDER BY created_at DESC LIMIT ?')
      .all(limit) as unknown as UsageRow[];
    return rows.map(mapUsage);
  }
}

export interface SummaryRecord {
  id: string;
  threadId: string;
  text: string;
  coveredCount: number;
  upToMessageId: string;
  coveredHash: string;
  tokenEstimate: number;
  createdAt: string;
  updatedAt: string;
}

interface SummaryRow {
  id: string;
  thread_id: string;
  text: string;
  covered_count: number;
  up_to_message_id: string;
  covered_hash: string;
  token_estimate: number;
  created_at: string;
  updated_at: string;
}

function mapSummary(row: SummaryRow): SummaryRecord {
  return {
    id: row.id,
    threadId: row.thread_id,
    text: row.text,
    coveredCount: Number(row.covered_count),
    upToMessageId: row.up_to_message_id,
    coveredHash: row.covered_hash,
    tokenEstimate: Number(row.token_estimate),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/** Internal repository for cached rolling conversation summaries (M6, WP-07). */
export class SummariesRepo {
  private readonly db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
  }

  getByThread(threadId: string): SummaryRecord | null {
    const row = this.db.prepare('SELECT * FROM summaries WHERE thread_id = ?').get(threadId) as
      SummaryRow | undefined;
    return row ? mapSummary(row) : null;
  }

  upsert(input: {
    threadId: string;
    text: string;
    coveredCount: number;
    upToMessageId: string;
    coveredHash: string;
    tokenEstimate: number;
  }): SummaryRecord {
    const id = newId();
    const now = nowIso();
    const tokenEstimate = Math.max(0, Math.floor(input.tokenEstimate));
    this.db
      .prepare(
        `INSERT INTO summaries (id, thread_id, text, covered_count, up_to_message_id, covered_hash, token_estimate, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(thread_id) DO UPDATE SET
           text = excluded.text,
           covered_count = excluded.covered_count,
           up_to_message_id = excluded.up_to_message_id,
           covered_hash = excluded.covered_hash,
           token_estimate = excluded.token_estimate,
           updated_at = excluded.updated_at`,
      )
      .run(
        id,
        input.threadId,
        input.text,
        Math.max(0, Math.floor(input.coveredCount)),
        input.upToMessageId,
        input.coveredHash,
        tokenEstimate,
        now,
        now,
      );
    return this.getByThread(input.threadId)!;
  }

  deleteByThread(threadId: string): boolean {
    const result = this.db.prepare('DELETE FROM summaries WHERE thread_id = ?').run(threadId);
    return result.changes > 0;
  }
}

export interface ProjectSummary {
  id: string;
  name: string;
  path: string;
  trust: 'untrusted' | 'trusted';
}

/** Read-only lookup used by M6 to check project root & trust status before reading instructions. */
export class ProjectsLookupRepo {
  private readonly db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
  }

  getById(id: string): ProjectSummary | null {
    const row = this.db
      .prepare('SELECT id, name, path, trust FROM projects WHERE id = ?')
      .get(id) as ProjectSummary | undefined;
    return row ?? null;
  }

  /** Read-only list of known projects (WP-15; M22/WP-28 will extend project CRUD). */
  list(): ProjectSummary[] {
    const rows = this.db
      .prepare('SELECT id, name, path, trust FROM projects ORDER BY name ASC, id ASC')
      .all() as unknown as ProjectSummary[];
    return rows;
  }

  /** Internal helper to update project trust (exposed via M22 UI in WP-22). */
  setTrust(id: string, trust: 'untrusted' | 'trusted'): boolean {
    const result = this.db
      .prepare('UPDATE projects SET trust = ?, updated_at = ? WHERE id = ?')
      .run(trust, nowIso(), id);
    return result.changes > 0;
  }
}
