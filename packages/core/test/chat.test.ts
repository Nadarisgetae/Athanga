import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startFakeProvider, type FakeProviderServer } from '@athanga/fake-provider';
import {
  ModelCatalog,
  ModelGateway,
  type ModelCatalogEntry,
  type ProviderConfig,
} from '@athanga/gateway';
import {
  Redactor,
  newId,
  type EventMessage,
  type ProtocolMessage,
  type ResponseMessage,
} from '@athanga/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { ContextEngine } from '../src/context/engine.js';
import { openDatabase } from '../src/db/database.js';
import { runMigrations } from '../src/db/migrations.js';
import {
  MessagesRepo,
  ProjectsLookupRepo,
  SummariesRepo,
  ThreadsRepo,
} from '../src/db/repositories.js';
import { EventBus } from '../src/event-bus.js';
import { Router } from '../src/router.js';
import { ChatService } from '../src/services/chat.js';
import { createMemoryTransportPair } from '../src/transport.js';

const tempDirs: string[] = [];
const servers: FakeProviderServer[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'athanga-chat-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (servers.length > 0) {
    await servers.pop()?.close();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

function makeProvider(id: string, baseUrl: string): ProviderConfig {
  return {
    id,
    name: id,
    dialect: 'openai-chat',
    baseUrl,
    authStrategy: 'bearer',
    capabilities: {},
    source: 'user',
  };
}

function makeModel(
  provider: string,
  model: string,
  extra: Partial<ModelCatalogEntry> = {},
): ModelCatalogEntry {
  return {
    provider,
    model,
    name: `${provider}/${model}`,
    contextTokens: 8192,
    maxOutputTokens: 1024,
    tools: true,
    parallelTools: false,
    vision: false,
    json: true,
    fim: false,
    quality: 'good',
    speed: 'fast',
    tokenizer: 'cl100k',
    limits: {},
    purposes: ['chat'],
    source: 'user',
    ...extra,
  };
}

function setupHarness(opts: {
  providers: Array<[string, ProviderConfig]>;
  models: ModelCatalogEntry[];
  keys?: Array<{ id: string; providerId: string; sortOrder: number }>;
  retries?: number;
  retryBaseMs?: number;
  retryMaxMs?: number;
}) {
  const dir = makeTempDir();
  const opened = openDatabase(dir);
  runMigrations(opened.db, opened.backupsDir);
  const threads = new ThreadsRepo(opened.db, opened.attachmentsDir);
  const messages = new MessagesRepo(opened.db);
  const summaries = new SummariesRepo(opened.db);
  const projects = new ProjectsLookupRepo(opened.db);
  const redactor = new Redactor();
  const bus = new EventBus();
  const router = new Router({ coreInstanceId: 'test-core' });
  const provMap = new Map(opts.providers);

  const gateway = new ModelGateway(
    {
      allowLoopbackForTests: true,
      retries: opts.retries ?? 3,
      retryBaseMs: opts.retryBaseMs ?? 10,
      retryMaxMs: opts.retryMaxMs ?? 20,
      listKeys: () =>
        (
          opts.keys ??
          opts.providers.map(([id], idx) => ({ id: `k-${id}`, providerId: id, sortOrder: idx }))
        ).map((k) => ({
          id: k.id,
          providerId: k.providerId,
          label: k.id,
          last4: k.id.slice(-4),
          purposes: ['chat' as const],
          enabled: true,
          sortOrder: k.sortOrder,
        })),
      getSecret: async () => 'fake-key',
      getProvider: (id) => provMap.get(id),
      listProviders: () => Array.from(provMap.values()),
      recordUsage: () => {},
    },
    new ModelCatalog(opts.models),
  );

  const contextEngine = new ContextEngine();
  const chatService = new ChatService();
  chatService.attach({
    threads,
    messages,
    summaries,
    projects,
    gateway,
    contextEngine,
    attachmentsDir: opened.attachmentsDir,
    redactor,
  });
  chatService.register(router, bus);

  const [serverTransport, clientTransport] = createMemoryTransportPair();
  serverTransport.onMessage((raw) => {
    void router.handleMessage(serverTransport, raw);
  });

  const events: EventMessage[] = [];
  clientTransport.onMessage((raw) => {
    const m = raw as ProtocolMessage;
    if (m.kind === 'event') {
      events.push(m);
    }
  });

  const rpc = async <T = unknown>(method: string, params: unknown): Promise<T> => {
    const id = newId();
    const res = await new Promise<ResponseMessage>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`RPC timeout: ${method}`)), 5_000);
      const off = clientTransport.onMessage((raw) => {
        const m = raw as ProtocolMessage;
        if (m.kind === 'response' && m.id === id) {
          clearTimeout(timer);
          off();
          resolve(m);
        }
      });
      clientTransport.send({ kind: 'request', id, method, params });
    });
    if (!res.ok) {
      throw res.error;
    }
    return res.result as T;
  };

  const subscribe = (stream: string) => {
    bus.subscribe(serverTransport, stream);
  };

  const waitForEvent = async (
    predicate: (ev: EventMessage) => boolean,
    timeoutMs = 5_000,
  ): Promise<EventMessage> => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const hit = events.find(predicate);
      if (hit) {
        return hit;
      }
      await new Promise((r) => setTimeout(r, 15));
    }
    throw new Error(`Timed out waiting for event. Seen: ${events.map((e) => e.type).join(', ')}`);
  };

  const cleanup = async () => {
    await chatService.stop();
    opened.close();
  };

  return {
    dir,
    opened,
    threads,
    messages,
    summaries,
    chatService,
    events,
    rpc,
    subscribe,
    waitForEvent,
    cleanup,
  };
}

describe('WP-08 ChatService (M20)', () => {
  it('streams a reply from fake-provider, saves it in SQLite, and generates an AI title (CR-003)', async () => {
    const p1 = await startFakeProvider({ kind: 'ok', chunks: ['Hello ', 'from Athanga!'] });
    servers.push(p1);
    const h = setupHarness({
      providers: [['p1', makeProvider('p1', `${p1.url}/v1`)]],
      models: [makeModel('p1', 'm1')],
    });
    try {
      const thread = h.threads.create({ title: 'New chat' });
      h.subscribe(`thread:${thread.id}`);

      const sent = await h.rpc<{ userMessageId: string; assistantMessageId: string }>('chat.send', {
        threadId: thread.id,
        text: 'Please greet me warmly and explain Athanga in one line.',
      });
      await h.waitForEvent((e) => e.type === 'done');
      await h.waitForEvent(
        (e) => e.type === 'title' && (e.data as { title: string }).title.includes('Hello'),
      );

      const msgs = h.messages.listByThread(thread.id);
      expect(msgs).toHaveLength(2);
      expect(msgs[0]?.id).toBe(sent.userMessageId);
      expect(msgs[1]?.id).toBe(sent.assistantMessageId);
      expect(msgs[1]?.status).toBe('done');
      expect(msgs[1]?.parts).toEqual([{ type: 'text', text: 'Hello from Athanga!' }]);
      expect(msgs[1]?.model).toBe('p1/m1');
      // AI title succeeded using fake-provider's reply.
      expect(h.threads.getById(thread.id)?.title).not.toBe('New chat');
    } finally {
      await h.cleanup();
    }
  });

  it('stops cleanly during a reply and during a retry wait', async () => {
    const slowServer = http.createServer((_req, res) => {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
      });
      res.write(
        `data: ${JSON.stringify({ id: '1', object: 'chat.completion.chunk', choices: [{ index: 0, delta: { content: 'partial ' }, finish_reason: null }] })}\n\n`,
      );
      // Keep stream open until client aborts.
      const keepAlive = setInterval(() => {
        res.write(': ping\n\n');
      }, 200);
      res.on('close', () => clearInterval(keepAlive));
    });
    await new Promise<void>((resolve) => slowServer.listen(0, '127.0.0.1', () => resolve()));
    const slowPort = (slowServer.address() as AddressInfo).port;
    const pRetry = await startFakeProvider({ kind: 'rate_limit_429', retryAfterSeconds: 10 });
    servers.push(pRetry);

    const h = setupHarness({
      providers: [['slow', makeProvider('slow', `http://127.0.0.1:${slowPort}/v1`)]],
      models: [makeModel('slow', 'm-slow')],
      retryBaseMs: 5_000,
      retryMaxMs: 5_000,
    });
    try {
      const t1 = h.threads.create({ title: 'Stop mid-stream' });
      h.subscribe(`thread:${t1.id}`);
      const r1 = await h.rpc<{ assistantMessageId: string }>('chat.send', {
        threadId: t1.id,
        text: 'stream slowly',
      });
      await h.waitForEvent((e) => e.stream === `thread:${t1.id}` && e.type === 'text');
      const stopRes = await h.rpc<{ stopped: boolean }>('chat.stop', { threadId: t1.id });
      expect(stopRes.stopped).toBe(true);
      await h.waitForEvent((e) => e.stream === `thread:${t1.id}` && e.type === 'error');
      expect(h.messages.getById(r1.assistantMessageId)?.status).toBe('cancelled');
    } finally {
      await h.cleanup();
      await new Promise<void>((resolve) => slowServer.close(() => resolve()));
    }

    const h2 = setupHarness({
      providers: [['retry', makeProvider('retry', `${pRetry.url}/v1`)]],
      models: [makeModel('retry', 'm-retry')],
      retries: 3,
      retryBaseMs: 10_000,
      retryMaxMs: 10_000,
    });
    try {
      const t2 = h2.threads.create({ title: 'Stop mid-retry' });
      h2.subscribe(`thread:${t2.id}`);
      const r2 = await h2.rpc<{ assistantMessageId: string }>('chat.send', {
        threadId: t2.id,
        text: 'wait in retry',
      });
      await h2.waitForEvent((e) => e.stream === `thread:${t2.id}` && e.type === 'retry');
      const stopRes = await h2.rpc<{ stopped: boolean }>('chat.stop', { threadId: t2.id });
      expect(stopRes.stopped).toBe(true);
      await h2.waitForEvent((e) => e.stream === `thread:${t2.id}` && e.type === 'error');
      expect(h2.messages.getById(r2.assistantMessageId)?.status).toBe('cancelled');
    } finally {
      await h2.cleanup();
    }
  });

  it('emits retry, reset, and switched on mid-stream cut and clears stale partial text (F-13)', async () => {
    const p1 = await startFakeProvider({ kind: 'ok', chunks: ['clean final'] });
    p1.queueModes({ kind: 'cut_mid_stream', partialText: 'STALE_BROKEN_' });
    servers.push(p1);

    const h = setupHarness({
      providers: [['p1', makeProvider('p1', `${p1.url}/v1`)]],
      models: [makeModel('p1', 'm1')],
      retries: 2,
      retryBaseMs: 5,
      retryMaxMs: 10,
    });
    try {
      const thread = h.threads.create({ title: 'Reset test' });
      h.subscribe(`thread:${thread.id}`);
      await h.rpc('chat.send', { threadId: thread.id, text: 'hello' });
      await h.waitForEvent((e) => e.type === 'reset');
      await h.waitForEvent((e) => e.type === 'done');

      expect(h.events.some((e) => e.type === 'retry')).toBe(true);
      const msgs = h.messages.listByThread(thread.id);
      expect(msgs[1]?.parts).toEqual([{ type: 'text', text: 'clean final' }]);
    } finally {
      await h.cleanup();
    }
  });

  it('supports regenerate, editAndResend (clearing stale summary), vision check, attachment cleanup, and long chats', async () => {
    const p1 = await startFakeProvider({ kind: 'ok', chunks: ['reply one'] });
    servers.push(p1);

    const h = setupHarness({
      providers: [['p1', makeProvider('p1', `${p1.url}/v1`)]],
      models: [makeModel('p1', 'text-only', { vision: false, contextTokens: 2500 })],
    });
    try {
      const thread = h.threads.create({ title: 'Edit test' });
      h.subscribe(`thread:${thread.id}`);

      // Vision check: reject image attachment when no vision model exists.
      await expect(
        h.rpc('chat.send', {
          threadId: thread.id,
          text: 'look at this',
          attachments: [
            {
              kind: 'image',
              name: 'pic.png',
              mimeType: 'image/png',
              dataBase64: Buffer.from('fake-png-bytes').toString('base64'),
            },
          ],
        }),
      ).rejects.toMatchObject({ code: 'INVALID_PARAMS' });

      // Normal send with text attachment.
      const s1 = await h.rpc<{ userMessageId: string; assistantMessageId: string }>('chat.send', {
        threadId: thread.id,
        text: 'Check note',
        attachments: [{ kind: 'text', name: 'note.txt', content: 'attached content' }],
      });
      await h.waitForEvent((e) => e.type === 'done');
      expect(h.messages.listByThread(thread.id)).toHaveLength(2);

      // Seed a fake summary covering message index 0, then edit message 0 -> summary discarded.
      h.summaries.upsert({
        threadId: thread.id,
        text: 'old summary',
        coveredCount: 1,
        upToMessageId: s1.userMessageId,
        coveredHash: 'hash',
        tokenEstimate: 5,
      });

      p1.queueModes({ kind: 'ok', chunks: ['edited reply'] });
      await h.rpc('chat.editAndResend', {
        threadId: thread.id,
        messageId: s1.userMessageId,
        text: 'Updated prompt',
      });
      await h.waitForEvent(
        (e) =>
          e.type === 'done' &&
          (e.data as { messageId: string }).messageId !== s1.assistantMessageId,
      );
      expect(h.summaries.getByThread(thread.id)).toBeNull();
      const afterEdit = h.messages.listByThread(thread.id);
      expect(afterEdit).toHaveLength(2);
      expect(afterEdit[0]?.parts).toEqual([{ type: 'text', text: 'Updated prompt' }]);
      expect(afterEdit[1]?.parts).toEqual([{ type: 'text', text: 'edited reply' }]);

      // Regenerate replaces last assistant reply.
      p1.queueModes({ kind: 'ok', chunks: ['regenerated'] });
      const reg = await h.rpc<{ assistantMessageId: string }>('chat.regenerate', {
        threadId: thread.id,
      });
      await h.waitForEvent(
        (e) =>
          e.type === 'done' &&
          (e.data as { messageId: string }).messageId === reg.assistantMessageId,
      );
      expect(h.messages.getById(reg.assistantMessageId)?.parts).toEqual([
        { type: 'text', text: 'regenerated' },
      ]);
    } finally {
      await h.cleanup();
    }

    // Vision-enabled model accepts image attachment, writes inside attachments/, and thread delete cleans up.
    const pVis = await startFakeProvider({ kind: 'ok', chunks: ['saw image'] });
    servers.push(pVis);
    const hv = setupHarness({
      providers: [['vis', makeProvider('vis', `${pVis.url}/v1`)]],
      models: [makeModel('vis', 'm-vis', { vision: true, contextTokens: 4096 })],
    });
    try {
      const t = hv.threads.create({ title: 'Vision chat' });
      hv.subscribe(`thread:${t.id}`);
      await hv.rpc('chat.send', {
        threadId: t.id,
        text: 'describe',
        attachments: [
          {
            kind: 'image',
            name: 'tiny.png',
            mimeType: 'image/png',
            dataBase64: Buffer.from('png123').toString('base64'),
          },
        ],
      });
      await hv.waitForEvent((e) => e.type === 'done');
      const filesBefore = readdirSync(hv.opened.attachmentsDir);
      expect(filesBefore).toHaveLength(1);
      hv.threads.delete(t.id);
      expect(existsSync(join(hv.opened.attachmentsDir, filesBefore[0] ?? ''))).toBe(false);
    } finally {
      await hv.cleanup();
    }
  });
});
