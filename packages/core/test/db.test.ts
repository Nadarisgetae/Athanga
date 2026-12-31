import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { newId, type ProtocolMessage, type ResponseMessage } from '@athanga/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { backupDatabase, openDatabase, withTransaction } from '../src/db/database.js';
import { MIGRATIONS, runMigrations } from '../src/db/migrations.js';
import {
  DELETE_THREAD_CLEANUP,
  MessagesRepo,
  SettingsRepo,
  SummariesRepo,
  ThreadsRepo,
} from '../src/db/repositories.js';
import { CoreHost } from '../src/host.js';
import { createMemoryTransportPair } from '../src/transport.js';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'athanga-db-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

async function sendRpc(
  client: ReturnType<typeof createMemoryTransportPair>[1],
  method: string,
  params: unknown,
): Promise<ResponseMessage> {
  const id = newId();
  return new Promise<ResponseMessage>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`RPC timeout: ${method}`)), 2_000);
    const off = client.onMessage((raw) => {
      const m = raw as ProtocolMessage;
      if (m.kind === 'response' && m.id === id) {
        clearTimeout(timer);
        off();
        resolve(m);
      }
    });
    client.send({ kind: 'request', id, method, params });
  });
}

describe('SQLite persistence', () => {
  it('enables WAL, foreign_keys, secure_delete, and creates all 7 initial tables', () => {
    const dir = makeTempDir();
    const opened = openDatabase(dir);
    try {
      const mode = opened.db.prepare('PRAGMA journal_mode').get() as { journal_mode: string };
      const fk = opened.db.prepare('PRAGMA foreign_keys').get() as { foreign_keys: number };
      const sd = opened.db.prepare('PRAGMA secure_delete').get() as { secure_delete: number };
      expect(mode.journal_mode.toLowerCase()).toBe('wal');
      expect(fk.foreign_keys).toBe(1);
      expect(sd.secure_delete).toBe(1);
      expect(existsSync(opened.backupsDir)).toBe(true);
      expect(existsSync(opened.attachmentsDir)).toBe(true);

      const mig = runMigrations(opened.db, opened.backupsDir);
      expect(mig.fromVersion).toBe(0);
      expect(mig.toVersion).toBe(9);

      const tables = (
        opened.db
          .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
          .all() as unknown as Array<{ name: string }>
      ).map((t) => t.name);

      for (const expected of [
        'schema_migrations',
        'settings',
        'projects',
        'threads',
        'messages',
        'providers',
        'provider_keys',
        'usage',
        'summaries',
        'permission_rules',
        'approvals',
        'audit_log',
        'scope_rules',
        'mcp_servers',
        'plugin_installs',
        'worktrees',
        'snapshots',
        'runs',
        'run_events',
        'checkpoints',
        'key_groups',
        'limit_reports',
      ]) {
        expect(tables).toContain(expected);
      }
    } finally {
      opened.close();
    }
  });

  it('backs up before migrations, keeps at most 3 backups, and preserves data', () => {
    const dir = makeTempDir();
    const opened = openDatabase(dir);
    try {
      runMigrations(opened.db, opened.backupsDir);
      const settings = new SettingsRepo(opened.db);
      settings.set('theme', 'bw');

      // Rotate more than 3 backups manually.
      for (let i = 0; i < 4; i += 1) {
        backupDatabase(opened.db, opened.backupsDir, 3, `manual-${i}`);
      }
      expect(
        readdirSync(opened.backupsDir).filter((f) => f.endsWith('.db')).length,
      ).toBeLessThanOrEqual(3);

      // Migrate from v9 -> v10 with a backup.
      const mig10 = runMigrations(opened.db, opened.backupsDir, [
        ...MIGRATIONS,
        {
          version: 10,
          name: 'test-col',
          sql: 'ALTER TABLE threads ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0;',
        },
      ]);
      expect(mig10.fromVersion).toBe(9);
      expect(mig10.toVersion).toBe(10);
      expect(mig10.backupPath).not.toBeNull();
      expect(existsSync(mig10.backupPath ?? '')).toBe(true);
      expect(settings.get('theme')).toBe('bw');
    } finally {
      opened.close();
    }
  });

  it('refuses to open a database newer than the app with DB_NEWER_THAN_APP', () => {
    const dir = makeTempDir();
    const opened = openDatabase(dir);
    try {
      runMigrations(opened.db, opened.backupsDir);
      opened.db
        .prepare(
          "INSERT INTO schema_migrations (version, name, applied_at) VALUES (99, 'future', '2027-01-01T00:00:00.000Z')",
        )
        .run();

      expect(() => runMigrations(opened.db, opened.backupsDir)).toThrow(/newer than this app/i);
      try {
        runMigrations(opened.db, opened.backupsDir);
      } catch (err) {
        expect((err as { code?: string }).code).toBe('DB_NEWER_THAN_APP');
      }
    } finally {
      opened.close();
    }
  });

  it('preserves a corrupted database file untouched and throws a clear error', () => {
    const dir = makeTempDir();
    const dbPath = join(dir, 'athanga.db');
    writeFileSync(dbPath, 'not a valid sqlite database', 'utf8');

    expect(() => openDatabase(dir)).toThrow(/damaged/i);
    expect(readFileSync(dbPath, 'utf8')).toBe('not a valid sqlite database');
  });

  it('persists threads/messages across restart, recovers streaming -> failed, and resets partial replies', () => {
    const dir = makeTempDir();
    const first = openDatabase(dir);
    runMigrations(first.db, first.backupsDir);
    const threads1 = new ThreadsRepo(first.db, first.attachmentsDir);
    const msgs1 = new MessagesRepo(first.db);

    const thread = threads1.create({ title: 'First chat' });
    msgs1.appendUserMessage(thread.id, [{ type: 'text', text: 'Hi' }]);
    const partial = msgs1.createStreamingAssistantMessage(thread.id, 'fake/m1');
    msgs1.updateAssistantParts(partial.id, [{ type: 'text', text: 'Partial...' }]);
    msgs1.resetAssistantParts(partial.id);
    expect(msgs1.listByThread(thread.id)[1]?.parts).toEqual([]);
    msgs1.updateAssistantParts(partial.id, [{ type: 'text', text: 'Half reply' }]);
    first.close();

    // Reopen simulates restart after crash.
    const second = openDatabase(dir);
    try {
      const threads2 = new ThreadsRepo(second.db, second.attachmentsDir);
      const msgs2 = new MessagesRepo(second.db);
      expect(msgs2.recoverInterruptedStreaming()).toBe(1);
      expect(threads2.list().map((t) => t.title)).toEqual(['First chat']);
      const list = msgs2.listByThread(thread.id);
      expect(list).toHaveLength(2);
      expect(list[1]?.status).toBe('failed');
      expect(list[1]?.parts).toEqual([{ type: 'text', text: 'Half reply' }]);
    } finally {
      second.close();
    }
  });

  it('cascades thread delete to messages and removes only safe attachment files', () => {
    const dir = makeTempDir();
    const opened = openDatabase(dir);
    try {
      runMigrations(opened.db, opened.backupsDir);
      const threads = new ThreadsRepo(opened.db, opened.attachmentsDir);
      const msgs = new MessagesRepo(opened.db);

      const safeFile = join(opened.attachmentsDir, 'img-1.png');
      const outsideFile = join(dir, 'keep-me.txt');
      writeFileSync(safeFile, 'png-bytes');
      writeFileSync(outsideFile, 'must-stay');

      const thread = threads.create({ title: 'To delete' });
      const summaries = new SummariesRepo(opened.db);
      msgs.appendUserMessage(thread.id, [
        { type: 'image', path: 'img-1.png', mimeType: 'image/png' },
        { type: 'image', path: '../keep-me.txt', mimeType: 'text/plain' },
      ]);
      summaries.upsert({
        threadId: thread.id,
        text: 'Summary text',
        coveredCount: 1,
        upToMessageId: 'msg-1',
        coveredHash: 'abc',
        tokenEstimate: 3,
      });

      expect(DELETE_THREAD_CLEANUP).toContain('summaries');
      threads.delete(thread.id);
      expect(threads.list()).toHaveLength(0);
      expect(msgs.listByThread(thread.id)).toHaveLength(0);
      expect(summaries.getByThread(thread.id)).toBeNull();
      expect(existsSync(safeFile)).toBe(false);
      expect(existsSync(outsideFile)).toBe(true);
    } finally {
      opened.close();
    }
  });

  it('leaves the database clean and openable after a rolled-back transaction', () => {
    const dir = makeTempDir();
    const opened = openDatabase(dir);
    runMigrations(opened.db, opened.backupsDir);
    const threads = new ThreadsRepo(opened.db, opened.attachmentsDir);

    expect(() =>
      withTransaction(opened.db, () => {
        threads.create({ title: 'Will roll back' });
        throw new Error('simulated failure mid-write');
      }),
    ).toThrow('simulated failure mid-write');
    opened.close();

    const reopened = openDatabase(dir);
    try {
      const check = reopened.db.prepare('PRAGMA quick_check(1)').get() as { quick_check: string };
      expect(check.quick_check).toBe('ok');
      expect(new ThreadsRepo(reopened.db, reopened.attachmentsDir).list()).toHaveLength(0);
    } finally {
      reopened.close();
    }
  });

  it('wires settings.*, threads.*, and read-only messages.list via CoreHost (no messages.create)', async () => {
    const dir = makeTempDir();
    const logsDir = join(dir, 'logs');
    const host = new CoreHost({
      controlPort: {
        send() {},
        onMessage(cb) {
          cb({ kind: 'paths', dataDir: dir, logsDir });
        },
      },
    });
    const [coreEnd, clientEnd] = createMemoryTransportPair();
    host.attachTransport(coreEnd);

    await sendRpc(clientEnd, 'settings.set', { key: 'ui.lang', value: 'en' });
    const setting = await sendRpc(clientEnd, 'settings.get', { key: 'ui.lang' });
    expect(setting.ok && setting.result).toEqual({ key: 'ui.lang', value: 'en' });

    const created = await sendRpc(clientEnd, 'threads.create', { title: 'Demo' });
    expect(created.ok).toBe(true);
    const threadId = (created.ok ? (created.result as { id: string }).id : '') || '';

    const renamed = await sendRpc(clientEnd, 'threads.rename', { id: threadId, title: 'Renamed' });
    expect(renamed.ok && (renamed.result as { title: string }).title).toBe('Renamed');

    const listed = await sendRpc(clientEnd, 'threads.list', {});
    expect(listed.ok && (listed.result as { threads: unknown[] }).threads).toHaveLength(1);

    const msgs = await sendRpc(clientEnd, 'messages.list', { threadId });
    expect(msgs.ok && (msgs.result as { messages: unknown[] }).messages).toEqual([]);

    // Renderer must never be able to forge messages.
    const forge = await sendRpc(clientEnd, 'messages.create', { threadId, text: 'forged' });
    expect(forge.ok).toBe(false);
    if (!forge.ok) {
      expect(forge.error.code).toBe('NOT_FOUND');
    }

    const del = await sendRpc(clientEnd, 'threads.delete', { id: threadId });
    expect(del.ok).toBe(true);

    await host.shutdown();
  });
});
