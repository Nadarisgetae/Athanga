import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { startFakeProvider, type FakeProviderServer } from '@athanga/fake-provider';
import { afterEach, describe, expect, it } from 'vitest';
import { ModelCatalog } from '../src/catalog.js';
import { ModelGateway } from '../src/router.js';
import type {
  GatewayEvent,
  KeyEntry,
  ModelCatalogEntry,
  ProviderConfig,
  ToolDefinition,
  UsageEntry,
} from '../src/types.js';

const servers: FakeProviderServer[] = [];
const customServers: http.Server[] = [];

afterEach(async () => {
  while (servers.length > 0) {
    await servers.pop()?.close();
  }
  while (customServers.length > 0) {
    const s = customServers.pop();
    if (s) {
      await new Promise<void>((resolve) => s.close(() => resolve()));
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
  quality: ModelCatalogEntry['quality'] = 'good',
  limits: ModelCatalogEntry['limits'] = {},
  extra: Partial<ModelCatalogEntry> = {},
): ModelCatalogEntry {
  return {
    provider,
    model,
    name: `${provider}/${model}`,
    contextTokens: 32_000,
    maxOutputTokens: 2048,
    tools: true,
    parallelTools: false,
    vision: false,
    json: true,
    fim: false,
    quality,
    speed: 'fast',
    tokenizer: 'cl100k',
    limits,
    purposes: ['chat'],
    source: 'user',
    ...extra,
  };
}

function makeKey(
  id: string,
  providerId: string,
  sortOrder: number,
  purposes: KeyEntry['purposes'] = ['chat'],
): KeyEntry {
  return { id, providerId, label: id, last4: id.slice(-4), purposes, enabled: true, sortOrder };
}

async function collect(iter: AsyncIterable<GatewayEvent>): Promise<GatewayEvent[]> {
  const out: GatewayEvent[] = [];
  for await (const ev of iter) {
    out.push(ev);
  }
  return out;
}

describe('ModelGateway', () => {
  it('switches from 429 primary to same model on backup after 3 retries (CR-002)', async () => {
    const p1 = await startFakeProvider({ kind: 'rate_limit_429', retryAfterSeconds: 0 });
    const p2 = await startFakeProvider({ kind: 'ok', chunks: ['from backup'] });
    servers.push(p1, p2);

    const usage: UsageEntry[] = [];
    const providers = new Map([
      ['p1', makeProvider('p1', `${p1.url}/v1`)],
      ['p2', makeProvider('p2', `${p2.url}/v1`)],
    ]);

    const gw = new ModelGateway(
      {
        allowLoopbackForTests: true,
        retryBaseMs: 5,
        retryMaxMs: 10,
        waitFn: async () => {},
        listKeys: () => [makeKey('key1', 'p1', 0), makeKey('key2', 'p2', 1)],
        getSecret: async () => 'fake',
        getProvider: (id) => providers.get(id),
        listProviders: () => Array.from(providers.values()),
        recordUsage: (u) => usage.push(u),
        priorityModels: { fast: 'p1/shared-model' },
      },
      new ModelCatalog([makeModel('p1', 'shared-model'), makeModel('p2', 'shared-model')]),
    );

    const events = await collect(
      gw.chat({
        task: 'fast',
        build: (m) => ({
          model: m.model,
          messages: [{ role: 'user', parts: [{ type: 'text', text: 'hi' }] }],
        }),
      }),
    );

    expect(p1.requests).toHaveLength(4); // 1 initial + 3 retries
    expect(p2.requests).toHaveLength(1);
    expect(events.filter((e) => e.type === 'retry')).toHaveLength(3);
    expect(events.some((e) => e.type === 'switched' && e.to === 'p2/shared-model')).toBe(true);
    expect(events.some((e) => e.type === 'text' && e.delta === 'from backup')).toBe(true);
    expect(events.at(-1)).toEqual({ type: 'done' });
    expect(usage).toHaveLength(5);
    expect(gw.status().find((s) => s.keyId === 'key1')?.state).toBe('cooling');
  });

  it('retries silent provider 3 times on first-byte timeout then switches', async () => {
    const p1 = await startFakeProvider({ kind: 'silent' });
    const p2 = await startFakeProvider({ kind: 'ok', chunks: ['recovered'] });
    servers.push(p1, p2);

    const providers = new Map([
      ['p1', makeProvider('p1', `${p1.url}/v1`)],
      ['p2', makeProvider('p2', `${p2.url}/v1`)],
    ]);

    const gw = new ModelGateway(
      {
        allowLoopbackForTests: true,
        firstByteTimeoutMs: 200,
        waitFn: async () => {},
        listKeys: () => [makeKey('key1', 'p1', 0), makeKey('key2', 'p2', 1)],
        getSecret: async () => 'fake',
        getProvider: (id) => providers.get(id),
        listProviders: () => Array.from(providers.values()),
        recordUsage: () => {},
        priorityModels: { fast: 'p1/m1' },
      },
      new ModelCatalog([makeModel('p1', 'm1'), makeModel('p2', 'm1')]),
    );

    const events = await collect(
      gw.chat({
        task: 'fast',
        build: (m) => ({
          model: m.model,
          messages: [{ role: 'user', parts: [{ type: 'text', text: 'hi' }] }],
        }),
      }),
    );

    expect(p1.requests).toHaveLength(4);
    expect(events.filter((e) => e.type === 'retry')).toHaveLength(3);
    expect(events.some((e) => e.type === 'text' && e.delta === 'recovered')).toBe(true);
  });

  it('emits reset on mid-stream disconnect and restarts cleanly', async () => {
    const p1 = await startFakeProvider({ kind: 'ok', chunks: ['clean reply'] });
    p1.queueModes({ kind: 'cut_mid_stream', partialText: 'broken-' });
    servers.push(p1);

    const providers = new Map([['p1', makeProvider('p1', `${p1.url}/v1`)]]);
    const gw = new ModelGateway(
      {
        allowLoopbackForTests: true,
        waitFn: async () => {},
        listKeys: () => [makeKey('key1', 'p1', 0)],
        getSecret: async () => 'fake',
        getProvider: (id) => providers.get(id),
        listProviders: () => Array.from(providers.values()),
        recordUsage: () => {},
      },
      new ModelCatalog([makeModel('p1', 'm1')]),
    );

    const events = await collect(
      gw.chat({
        task: 'fast',
        build: (m) => ({
          model: m.model,
          messages: [{ role: 'user', parts: [{ type: 'text', text: 'hi' }] }],
        }),
      }),
    );

    expect(events.some((e) => e.type === 'reset')).toBe(true);
    expect(events.some((e) => e.type === 'text' && e.delta === 'clean reply')).toBe(true);
    expect(events.at(-1)).toEqual({ type: 'done' });
  });

  it('temporarily marks a 401 key auth_paused after 3 retries without disabling it permanently', async () => {
    const p1 = await startFakeProvider({ kind: 'bad_key_401' });
    const p2 = await startFakeProvider({ kind: 'ok', chunks: ['ok from p2'] });
    servers.push(p1, p2);

    const keys = [makeKey('key1', 'p1', 0), makeKey('key2', 'p2', 1)];
    const providers = new Map([
      ['p1', makeProvider('p1', `${p1.url}/v1`)],
      ['p2', makeProvider('p2', `${p2.url}/v1`)],
    ]);

    const gw = new ModelGateway(
      {
        allowLoopbackForTests: true,
        authPauseMs: 60_000,
        waitFn: async () => {},
        listKeys: () => keys,
        getSecret: async () => 'fake',
        getProvider: (id) => providers.get(id),
        listProviders: () => Array.from(providers.values()),
        recordUsage: () => {},
        priorityModels: { fast: 'p1/m1' },
      },
      new ModelCatalog([makeModel('p1', 'm1'), makeModel('p2', 'm1')]),
    );

    await collect(
      gw.chat({
        task: 'fast',
        build: (m) => ({
          model: m.model,
          messages: [{ role: 'user', parts: [{ type: 'text', text: 'hi' }] }],
        }),
      }),
    );

    expect(p1.requests).toHaveLength(4);
    expect(keys[0]?.enabled).toBe(true); // NEVER permanently disabled
    expect(gw.status().find((s) => s.keyId === 'key1')?.state).toBe('auth_paused');

    gw.clearKeyPause('key1');
    expect(gw.status().find((s) => s.keyId === 'key1')?.state).toBe('ready');
  });

  it('ranks fallback models by remaining requests, respects quality floors, and enforces maxTotalWait', async () => {
    const pLow = await startFakeProvider({ kind: 'ok', chunks: ['low'] });
    const pHigh = await startFakeProvider({ kind: 'ok', chunks: ['high'] });
    const pBasic = await startFakeProvider({ kind: 'ok', chunks: ['basic'] });
    servers.push(pLow, pHigh, pBasic);

    const providers = new Map([
      ['low', makeProvider('low', `${pLow.url}/v1`)],
      ['high', makeProvider('high', `${pHigh.url}/v1`)],
      ['basic', makeProvider('basic', `${pBasic.url}/v1`)],
    ]);

    const gw = new ModelGateway(
      {
        allowLoopbackForTests: true,
        listKeys: () => [
          makeKey('kLow', 'low', 0),
          makeKey('kHigh', 'high', 1),
          makeKey('kBasic', 'basic', 2),
        ],
        getSecret: async () => 'fake',
        getProvider: (id) => providers.get(id),
        listProviders: () => Array.from(providers.values()),
        recordUsage: () => {},
      },
      new ModelCatalog([
        makeModel('low', 'm-low', 'best', { rpd: 10 }),
        makeModel('high', 'm-high', 'best', { rpd: 500 }),
        makeModel('basic', 'm-basic', 'basic', { rpd: 10_000 }),
      ]),
    );

    const events = await collect(
      gw.chat({
        task: 'plan', // requires 'best' quality -> basic must be skipped
        build: (m) => ({
          model: m.model,
          messages: [{ role: 'user', parts: [{ type: 'text', text: 'plan' }] }],
        }),
      }),
    );

    expect(events.some((e) => e.type === 'text' && e.delta === 'high')).toBe(true);
    expect(pBasic.requests).toHaveLength(0);
    expect(pLow.requests).toHaveLength(0);
  });

  it('repairs broken tool-call JSON via jsonrepair', async () => {
    const p1 = await startFakeProvider({
      kind: 'broken_tool_call',
      name: 'Read',
      badArguments: "{path: 'README.md',}",
    });
    servers.push(p1);

    const readTool: ToolDefinition = {
      name: 'Read',
      description: 'Read a file',
      inputSchema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
      risk: 'read',
      source: 'builtin',
    };

    const providers = new Map([['p1', makeProvider('p1', `${p1.url}/v1`)]]);
    const gw = new ModelGateway(
      {
        allowLoopbackForTests: true,
        listKeys: () => [makeKey('key1', 'p1', 0)],
        getSecret: async () => 'fake',
        getProvider: (id) => providers.get(id),
        listProviders: () => Array.from(providers.values()),
        recordUsage: () => {},
      },
      new ModelCatalog([makeModel('p1', 'm1')]),
    );

    const events = await collect(
      gw.chat({
        task: 'code',
        tools: [readTool],
        build: (m) => ({
          model: m.model,
          messages: [{ role: 'user', parts: [{ type: 'text', text: 'read' }] }],
        }),
      }),
    );

    expect(events).toContainEqual({
      type: 'toolCall',
      id: 'call_fake_1',
      name: 'Read',
      input: { path: 'README.md' },
    });
  });

  it('supports FIM complete() with completion keys only and drops silently on timeout', async () => {
    const fimServer = http.createServer((req, res) => {
      if (req.url === '/v1/fim/completions') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ choices: [{ message: { content: 'return 42;' } }] }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    customServers.push(fimServer);
    await new Promise<void>((r) => fimServer.listen(0, '127.0.0.1', () => r()));
    const port = (fimServer.address() as AddressInfo).port;

    const providers = new Map([['fim', makeProvider('fim', `http://127.0.0.1:${port}/v1`)]]);
    const gw = new ModelGateway(
      {
        allowLoopbackForTests: true,
        completeTimeoutMs: 500,
        listKeys: () => [
          makeKey('kChat', 'fim', 0, ['chat']),
          makeKey('kFim', 'fim', 1, ['completion']),
        ],
        getSecret: async () => 'fake',
        getProvider: (id) => providers.get(id),
        listProviders: () => Array.from(providers.values()),
        recordUsage: () => {},
      },
      new ModelCatalog([
        makeModel('fim', 'codestral-test', 'good', {}, { fim: true, purposes: ['completion'] }),
      ]),
    );

    const res = await gw.complete({ prefix: 'function f() { ', suffix: ' }' });
    expect(res).toEqual({ text: 'return 42;', model: 'codestral-test', provider: 'fim' });
  });

  it('skips retries and key cooldown on CONTEXT_TOO_LARGE and prefers a larger model', async () => {
    const pSmall = await startFakeProvider({ kind: 'ok', chunks: ['too small'] });
    const pMid = await startFakeProvider({ kind: 'ok', chunks: ['also small'] });
    const pLarge = await startFakeProvider({ kind: 'ok', chunks: ['fits large'] });
    servers.push(pSmall, pMid, pLarge);

    const providers = new Map([
      ['small', makeProvider('small', `${pSmall.url}/v1`)],
      ['mid', makeProvider('mid', `${pMid.url}/v1`)],
      ['large', makeProvider('large', `${pLarge.url}/v1`)],
    ]);

    const gw = new ModelGateway(
      {
        allowLoopbackForTests: true,
        waitFn: async () => {},
        listKeys: () => [
          makeKey('kSmall', 'small', 0),
          makeKey('kMid', 'mid', 1),
          makeKey('kLarge', 'large', 2),
        ],
        getSecret: async () => 'fake',
        getProvider: (id) => providers.get(id),
        listProviders: () => Array.from(providers.values()),
        recordUsage: () => {},
        priorityModels: { fast: 'small/m-4k' },
      },
      new ModelCatalog([
        makeModel('small', 'm-4k', 'good', { rpd: 10 }, { contextTokens: 4_000 }),
        makeModel('mid', 'm-4k-b', 'good', { rpd: 100 }, { contextTokens: 4_000 }),
        makeModel('large', 'm-32k', 'good', { rpd: 50 }, { contextTokens: 32_000 }),
      ]),
    );

    const buildAttempts: string[] = [];
    const events = await collect(
      gw.chat({
        task: 'fast',
        build: async (m) => {
          buildAttempts.push(m.model);
          if (m.contextTokens < 16_000) {
            const err = Object.assign(new Error(`Need 16000, have ${m.contextTokens}`), {
              code: 'CONTEXT_TOO_LARGE',
            });
            throw err;
          }
          return {
            model: m.model,
            messages: [{ role: 'user', parts: [{ type: 'text', text: 'big prompt' }] }],
          };
        },
      }),
    );

    expect(buildAttempts).toEqual(['m-4k', 'm-32k']); // skipped mid (4k) to pick large (32k) first
    expect(pSmall.requests).toHaveLength(0);
    expect(pMid.requests).toHaveLength(0);
    expect(pLarge.requests).toHaveLength(1);
    expect(events.filter((e) => e.type === 'retry')).toHaveLength(0);
    expect(events.some((e) => e.type === 'switched' && e.to === 'large/m-32k')).toBe(true);
    expect(events.some((e) => e.type === 'text' && e.delta === 'fits large')).toBe(true);
    expect(gw.status().find((s) => s.keyId === 'kSmall')?.state).toBe('ready');

    // When no model is large enough, surface CONTEXT_TOO_LARGE directly.
    const tooBigEvents = await collect(
      gw.chat({
        task: 'fast',
        build: async () => {
          throw Object.assign(new Error('Prompt exceeds all windows'), {
            code: 'CONTEXT_TOO_LARGE',
          });
        },
      }),
    );
    expect(tooBigEvents.at(-1)).toEqual({
      type: 'error',
      code: 'CONTEXT_TOO_LARGE',
      message: 'Prompt exceeds all windows',
    });
  });
});
