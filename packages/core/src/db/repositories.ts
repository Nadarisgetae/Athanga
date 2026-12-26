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
 * Later modules extend this list (e.g., `summaries` in WP-07). Agent `runs` are NOT deleted.
 */
export const DELETE_THREAD_CLEANUP = ['messages', 'attachments'] as const;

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
  ): void {
    const now = nowIso();
    if (parts !== undefined) {
      this.db
        .prepare('UPDATE messages SET parts_json = ?, status = ?, updated_at = ? WHERE id = ?')
        .run(JSON.stringify(parts), status, now, messageId);
      return;
    }
    this.db
      .prepare('UPDATE messages SET status = ?, updated_at = ? WHERE id = ?')
      .run(status, now, messageId);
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
      | ProviderKeyRow
      | undefined;
    return row ? mapProviderKey(row) : null;
  }

  delete(id: string): boolean {
    const result = this.db.prepare('DELETE FROM provider_keys WHERE id = ?').run(id);
    return result.changes > 0;
  }

  clearAll(): void {
    this.db.prepare('DELETE FROM provider_keys').run();
  }
}
