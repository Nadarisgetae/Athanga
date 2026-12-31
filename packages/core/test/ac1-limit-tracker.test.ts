import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Redactor, newId } from '@athanga/shared';
import { startFakeProvider, type FakeProviderServer } from '@athanga/fake-provider';
import { ModelCatalog, ModelGateway, type ProviderConfig } from '@athanga/gateway';
import { afterEach, describe, expect, it } from 'vitest';
import { openDatabase, type OpenedDatabase } from '../src/db/database.js';
import { runMigrations } from '../src/db/migrations.js';
import { ProviderKeysRepo, SettingsRepo, UsageRepo } from '../src/db/repositories.js';
import { EventBus } from '../src/event-bus.js';
import {
  KeyGroupsRepo,
  LimitReportsRepo,
  LimitTracker,
  computeNextResetIso,
  parseRateLimitHeaders,
  parseResetValueToMs,
  zonedMidnightToUtcMs,
} from '../src/keys/index.js';
import { createSilentLogger } from '../src/logger.js';
import { Router } from '../src/router.js';
import { KEYS_SETTINGS_FREE_ONLY, KeysService } from '../src/services/keys.js';
import type { AsyncCipher } from '../src/vault/cipher.js';
import { VaultStore } from '../src/vault/vault-store.js';

const tempDirs: string[] = [];
const dbs: OpenedDatabase[] = [];
const servers: FakeProviderServer[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'athanga-ac1-'));
  tempDirs.push(dir);
  return dir;
}

function makeFakeCipher(): AsyncCipher {
  return {
    backend: 'safeStorage',
    async encrypt(plain: string): Promise<string> {
      return Buffer.from(`enc:${plain}`, 'utf8').toString('base64');
    },
    async decrypt(blob: string): Promise<string> {
      const s = Buffer.from(blob, 'base64').toString('utf8');
      if (!s.startsWith('enc:')) throw new Error('Bad fake blob');
      return s.slice(4);
    },
  };
}

function setupDb() {
  const dir = makeTempDir();
  const opened = openDatabase(dir);
  dbs.push(opened);
  runMigrations(opened.db, opened.backupsDir);
  return { dir, opened };
}

function makeCatalogEntry(provider: string, model: string, fim = false) {
  return {
    provider,
    model,
    name: model,
    quality: 'good' as const,
    contextTokens: 32_768,
    maxOutputTokens: 4_096,
    tools: true,
    parallelTools: true,
    vision: false,
    json: true,
    fim,
    speed: 'fast' as const,
    tokenizer: 'cl100k_base',
    purposes: fim ? (['chat', 'completion'] as const) : (['chat'] as const),
    limits: {},
    source: 'builtin' as const,
  };
}

afterEach(async () => {
  while (servers.length > 0) {
    await servers.pop()!.close();
  }
  while (dbs.length > 0) {
    dbs.pop()!.close();
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('AC-1 time windows & provider header parsers', () => {
  it('parses numeric seconds, Go-style compound durations, and ISO timestamps', () => {
    const now = Date.parse('2026-12-31T12:00:00.000Z');
    expect(parseResetValueToMs('60', now)).toBe(60_000);
    expect(parseResetValueToMs('7.66s', now)).toBe(7_660);
    expect(parseResetValueToMs('2m59.56s', now)).toBe(179_560);
    expect(parseResetValueToMs('1h30m', now)).toBe(5_400_000);
    expect(parseResetValueToMs('2026-12-31T12:05:00.000Z', now)).toBe(300_000);
    expect(parseResetValueToMs('', now)).toBeNull();
  });

  it('computes UTC and Pacific midnight resets accurately across DST boundaries', () => {
    // US spring-forward: 2026-03-08 (PST UTC-8 -> PDT UTC-7)
    expect(new Date(zonedMidnightToUtcMs(2026, 3, 8, 'America/Los_Angeles')).toISOString()).toBe(
      '2026-03-08T08:00:00.000Z',
    );
    expect(new Date(zonedMidnightToUtcMs(2026, 3, 9, 'America/Los_Angeles')).toISOString()).toBe(
      '2026-03-09T07:00:00.000Z',
    );
    expect(
      computeNextResetIso('day', 'pacific_midnight', Date.parse('2026-03-08T12:00:00.000Z')),
    ).toBe('2026-03-09T07:00:00.000Z');

    // US fall-back: 2026-11-01 (PDT UTC-7 -> PST UTC-8)
    expect(new Date(zonedMidnightToUtcMs(2026, 11, 1, 'America/Los_Angeles')).toISOString()).toBe(
      '2026-11-01T07:00:00.000Z',
    );
    expect(new Date(zonedMidnightToUtcMs(2026, 11, 2, 'America/Los_Angeles')).toISOString()).toBe(
      '2026-11-02T08:00:00.000Z',
    );
    expect(
      computeNextResetIso('day', 'pacific_midnight', Date.parse('2026-11-01T12:00:00.000Z')),
    ).toBe('2026-11-02T08:00:00.000Z');

    // UTC midnight
    expect(computeNextResetIso('day', 'utc_midnight', Date.parse('2026-12-31T23:30:00.000Z'))).toBe(
      '2027-01-01T00:00:00.000Z',
    );
  });

  it('maps Groq request headers to RPD and token headers to TPM (never reversed)', () => {
    const now = Date.parse('2026-12-31T12:00:00.000Z');
    const obs = parseRateLimitHeaders(
      'groq',
      {
        'x-ratelimit-limit-requests': '14400',
        'x-ratelimit-remaining-requests': '14399',
        'x-ratelimit-reset-requests': '2m59.56s',
        'x-ratelimit-limit-tokens': '6000',
        'x-ratelimit-remaining-tokens': '5500',
        'x-ratelimit-reset-tokens': '7.66s',
      },
      now,
    );
    const req = obs.find((o) => o.dimension === 'requests');
    const tok = obs.find((o) => o.dimension === 'tokens_total');
    expect(req?.window).toBe('day');
    expect(req?.limit).toBe(14400);
    expect(req?.remaining).toBe(14399);
    expect(tok?.window).toBe('minute');
    expect(tok?.limit).toBe(6000);
    expect(tok?.remaining).toBe(5500);
  });
});

describe('AC-1 LimitTracker core behavior', () => {
  it('tracks in-flight reservations, drift reconciliation, restart rebuild, and unknown traffic', () => {
    const { opened } = setupDb();
    const keysRepo = new ProviderKeysRepo(opened.db);
    const groupsRepo = new KeyGroupsRepo(opened.db);
    const reportsRepo = new LimitReportsRepo(opened.db);
    const usageRepo = new UsageRepo(opened.db);
    const bus = new EventBus();

    const k1 = keysRepo.insert({
      providerId: 'groq',
      label: 'Groq Key',
      last4: '1111',
      purposes: ['chat'],
    });
    const kUnknown = keysRepo.insert({
      providerId: 'gemini',
      label: 'Gemini Key',
      last4: '2222',
      purposes: ['chat'],
    });
    keysRepo.setLimitOverrides(k1.id, [
      { model: '*', dimension: 'requests', window: 'day', limit: 10 },
    ]);

    let nowMs = Date.parse('2026-12-31T12:00:00.000Z');
    const makeTracker = () =>
      new LimitTracker({
        db: opened.db,
        groups: groupsRepo,
        reports: reportsRepo,
        bus,
        listProviders: () => [
          {
            id: 'groq',
            name: 'Groq',
            baseUrl: 'https://api.groq.com/openai/v1',
            source: 'builtin',
          },
          {
            id: 'gemini',
            name: 'Gemini',
            baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
            source: 'builtin',
          },
        ],
        listKeys: () => keysRepo.list(),
        getCatalog: () => [makeCatalogEntry('groq', 'llama-3.3-70b')],
        getFreeModelsOnly: () => false,
        now: () => nowMs,
      });

    const tracker = makeTracker();
    // In-flight reservation reduces manual remaining from 10 -> 9 immediately.
    tracker.requestStarted({
      reservationId: 'r1',
      keyId: k1.id,
      providerId: 'groq',
      model: 'llama-3.3-70b',
      estimatedTokensIn: 100,
    });
    expect(tracker.rankCandidate(k1.id, 'llama-3.3-70b', 100).effectiveRequests).toBe(
      Math.floor(9 * 0.9),
    );

    // Finish swaps reservation for real usage.
    tracker.requestFinished({
      reservationId: 'r1',
      keyId: k1.id,
      providerId: 'groq',
      model: 'llama-3.3-70b',
      tokensIn: 120,
      tokensOut: 30,
      estimated: false,
      estimatedTokensIn: 100,
    });

    // Provider reports 6 left out of 10 (provider used 4 vs local used 1 -> drift = +3).
    tracker.providerHeaders(k1.id, 'groq', '*', {
      'x-ratelimit-limit-requests': '10',
      'x-ratelimit-remaining-requests': '6',
      'x-ratelimit-reset-requests': '1h',
    });
    const k1Bucket = tracker.getBucketsForKey(keysRepo.getById(k1.id)!)[0]!;
    expect(k1Bucket.source).toBe('provider_live');
    expect(k1Bucket.remaining).toBe(6);
    expect(k1Bucket.drift).toBe(3);

    // Failed request that never left PC does NOT count.
    tracker.requestFailed({
      reservationId: 'r2',
      keyId: kUnknown.id,
      providerId: 'gemini',
      model: 'gemini-2.5-flash',
      reachedProvider: false,
      estimatedTokensIn: 50,
      errorMessage: 'DNS error',
    });
    expect(tracker.getDetails(kUnknown.id)!.trafficToday.requests).toBe(0);

    // Failed request that DID reach provider counts as 1.
    tracker.requestFailed({
      reservationId: 'r3',
      keyId: kUnknown.id,
      providerId: 'gemini',
      model: 'gemini-2.5-flash',
      reachedProvider: true,
      estimatedTokensIn: 50,
      errorMessage: 'HTTP 500',
    });
    const unknownOverview = tracker.getOverview().providers.find((p) => p.providerId === 'gemini')!;
    expect(unknownOverview.leftNowLabel).toBe('No limit known (used today: 1)');

    // Persist a usage row and simulate restart rebuild.
    usageRepo.record({
      keyId: kUnknown.id,
      providerId: 'gemini',
      model: 'gemini-2.5-flash',
      inputTokens: 40,
      outputTokens: 10,
      attempt: 1,
      outcome: 'ok',
      latencyMs: 120,
      tokensEstimated: false,
      requestKind: 'chat',
    });
    const restarted = makeTracker();
    restarted.rebuildFromDatabase();
    expect(restarted.getDetails(k1.id)!.buckets[0]!.remaining).toBe(6);
    expect(restarted.getDetails(kUnknown.id)!.trafficToday.requests).toBe(1);
    nowMs += 1_000;
  });

  it('proposes shared groups on matching owner hints (never silent) and counts confirmed group once', () => {
    const { opened } = setupDb();
    const keysRepo = new ProviderKeysRepo(opened.db);
    const groupsRepo = new KeyGroupsRepo(opened.db);
    const reportsRepo = new LimitReportsRepo(opened.db);
    const bus = new EventBus();

    const k1 = keysRepo.insert({
      providerId: 'openrouter',
      label: 'OR 1',
      last4: 'aaaa',
      purposes: ['chat'],
    });
    const k2 = keysRepo.insert({
      providerId: 'openrouter',
      label: 'OR 2',
      last4: 'bbbb',
      purposes: ['chat'],
    });

    const tracker = new LimitTracker({
      db: opened.db,
      groups: groupsRepo,
      reports: reportsRepo,
      bus,
      listProviders: () => [
        {
          id: 'openrouter',
          name: 'OpenRouter',
          baseUrl: 'https://openrouter.ai/api/v1',
          source: 'builtin',
        },
      ],
      listKeys: () => keysRepo.list(),
      getCatalog: () => [],
      getFreeModelsOnly: () => false,
    });

    tracker.applyObservation(k1.id, 'openrouter', '*', {
      dimension: 'requests',
      window: 'day',
      resetRule: 'utc_midnight',
      limit: 50,
      remaining: 40,
      resetsAt: null,
      source: 'provider_endpoint',
      ownerHint: 'user_123',
    });
    tracker.applyObservation(k2.id, 'openrouter', '*', {
      dimension: 'requests',
      window: 'day',
      resetRule: 'utc_midnight',
      limit: 50,
      remaining: 40,
      resetsAt: null,
      source: 'provider_endpoint',
      ownerHint: 'user_123',
    });

    // Proposed, NOT confirmed yet -> neither key is silently grouped.
    const before = tracker.getOverview().providers[0]!;
    expect(before.proposedGroups).toHaveLength(1);
    expect(keysRepo.getById(k1.id)!.groupId).toBeNull();
    expect(keysRepo.getById(k2.id)!.groupId).toBeNull();

    // User accepts proposed group -> Level 1 overview counts group ONCE (40 left, not 80!).
    const grpId = before.proposedGroups[0]!.groupId;
    groupsRepo.setConfirmed(grpId, true);
    keysRepo.setGroup(k1.id, grpId);
    keysRepo.setGroup(k2.id, grpId);
    tracker.applyObservation(k1.id, 'openrouter', '*', {
      dimension: 'requests',
      window: 'day',
      resetRule: 'utc_midnight',
      limit: 50,
      remaining: 40,
      resetsAt: null,
      source: 'provider_endpoint',
    });
    const after = tracker.getOverview().providers[0]!;
    expect(after.proposedGroups).toHaveLength(0);
    expect(after.leftNowLabel).toContain('40 requests left');
    expect(tracker.rankCandidate(k1.id, '*', 1).groupKey).toBe(`group:${grpId}`);
    expect(tracker.rankCandidate(k2.id, '*', 1).groupKey).toBe(`group:${grpId}`);
  });
});

describe('AC-1 ModelGateway + KeysService end-to-end with fake-provider', () => {
  it('routes by remaining quota, skips empty/paid in freeModelsOnly, refreshes /key & /models, and never leaks secrets', async () => {
    const server = await startFakeProvider({ kind: 'ok', chunks: ['hi'] });
    servers.push(server);
    server.setKeyEndpoint({
      usage: 2,
      usage_daily: 0.5,
      limit: 10,
      limit_remaining: 8,
      is_free_tier: true,
      creator_user_id: 'owner-abc',
      free_model_daily_requests: { limit: 50, remaining: 42 },
    });
    server.setModels([
      { id: 'fake-model:free', pricing: { prompt: '0', completion: '0' } },
      { id: 'fake-paid', pricing: { prompt: '0.002', completion: '0.004' } },
    ]);

    const { dir, opened } = setupDb();
    const redactor = new Redactor();
    const keysRepo = new ProviderKeysRepo(opened.db);
    const groupsRepo = new KeyGroupsRepo(opened.db);
    const reportsRepo = new LimitReportsRepo(opened.db);
    const settingsRepo = new SettingsRepo(opened.db);
    const usageRepo = new UsageRepo(opened.db);
    const bus = new EventBus();
    const vaultStore = new VaultStore({
      dataDir: dir,
      keysRepo,
      redactor,
      safeStorageCipher: makeFakeCipher(),
    });

    const SECRET = 'sk-or-v1-super-secret-value-9876';
    const added = await vaultStore.addKey({
      provider: 'openrouter',
      label: 'Primary OR',
      key: SECRET,
      purposes: ['chat', 'completion'],
    });
    const fakeProvider: ProviderConfig = {
      id: 'openrouter',
      name: 'OpenRouter',
      dialect: 'openai-chat',
      baseUrl: `${server.url}/v1`,
      authStrategy: 'bearer',
      capabilities: { supportsStreamUsage: true },
      source: 'builtin',
    };

    const catalog = new ModelCatalog([
      makeCatalogEntry('openrouter', 'fake-model:free', true),
      makeCatalogEntry('openrouter', 'fake-paid', false),
    ]);
    const tracker = new LimitTracker({
      db: opened.db,
      groups: groupsRepo,
      reports: reportsRepo,
      bus,
      listProviders: () => [
        { id: 'openrouter', name: 'OpenRouter', baseUrl: fakeProvider.baseUrl, source: 'builtin' },
      ],
      listKeys: () => keysRepo.list(),
      getCatalog: () => catalog.list(),
      getFreeModelsOnly: () => settingsRepo.get(KEYS_SETTINGS_FREE_ONLY) === true,
    });

    const gateway = new ModelGateway(
      {
        allowLoopbackForTests: true,
        retries: 0,
        listKeys: () => keysRepo.list(),
        getSecret: (id) => vaultStore.getSecret(id),
        getProvider: (id) => (id === 'openrouter' ? fakeProvider : undefined),
        listProviders: () => [fakeProvider],
        recordUsage: (e) => {
          usageRepo.record(e);
        },
        getFreeModelsOnly: () => settingsRepo.get(KEYS_SETTINGS_FREE_ONLY) === true,
        limitTracker: {
          onRequestStarted: (i) => tracker.requestStarted(i),
          onRequestFinished: (i) => tracker.requestFinished(i),
          onRequestFailed: (i) => tracker.requestFailed(i),
          onRateLimited: (i) => tracker.rateLimited(i),
          onProviderHeaders: (k, p, m, h) => {
            tracker.providerHeaders(k, p, m, h);
          },
          rankCandidate: (k, m, e) => tracker.rankCandidate(k, m, e),
          isModelFree: (p, m) => tracker.isModelFree(p, m),
        },
      },
      catalog,
    );

    const keysService = new KeysService();
    keysService.attach({
      tracker,
      keysRepo,
      groupsRepo,
      settingsRepo,
      vaultStore,
      resolveProvider: (id) => (id === 'openrouter' ? fakeProvider : undefined),
      redactor,
      allowLoopbackForTests: true,
    });
    const router = new Router({ coreInstanceId: 'test', logger: createSilentLogger() });
    keysService.register(router, bus);

    // Invoke keys.refresh & keys.refreshModels directly via mock transport.
    const responses = new Map<string, unknown>();
    const transport = {
      send(msg: unknown) {
        const m = msg as { id: string; ok?: boolean; result?: unknown; error?: unknown };
        responses.set(m.id, m);
      },
      onMessage: () => () => {},
      onClose: () => () => {},
    };

    const req1 = newId();
    await router.handleMessage(transport, {
      kind: 'request',
      id: req1,
      method: 'keys.refresh',
      params: { keyId: added.id },
    });
    const refreshRes = responses.get(req1) as {
      ok?: boolean;
      error?: unknown;
      result?: { refreshed: boolean; message?: string; details: unknown };
    };
    expect(refreshRes.ok, JSON.stringify(refreshRes)).toBe(true);
    expect(refreshRes.result?.refreshed, JSON.stringify(refreshRes)).toBe(true);
    expect(JSON.stringify(refreshRes)).not.toContain(SECRET);
    expect(keysRepo.getById(added.id)!.tier).toBe('free');

    const req2 = newId();
    await router.handleMessage(transport, {
      kind: 'request',
      id: req2,
      method: 'keys.refreshModels',
      params: { providerId: 'openrouter', keyId: added.id },
    });
    const modelsRes = responses.get(req2) as {
      result: { ok: boolean; count: number; freeCount: number };
    };
    expect(modelsRes.result).toEqual({ ok: true, count: 2, freeCount: 1 });
    expect(tracker.isModelFree('openrouter', 'fake-model:free')).toBe(true);
    expect(tracker.isModelFree('openrouter', 'fake-paid')).toBe(false);

    // Enable freeModelsOnly -> asking for paid model skips fake-paid and falls back to fake-model:free!
    const req3 = newId();
    await router.handleMessage(transport, {
      kind: 'request',
      id: req3,
      method: 'keys.setFreeOnly',
      params: { enabled: true },
    });
    server.clearRequests();
    const events: string[] = [];
    for await (const ev of gateway.chat({
      task: 'code',
      model: 'openrouter/fake-paid',
      build: (m) => ({
        model: m.model,
        messages: [{ role: 'user', parts: [{ type: 'text', text: 'hi' }] }],
      }),
    })) {
      events.push(ev.type === 'error' ? ev.code : ev.type);
    }
    expect(events).toContain('done');
    expect(JSON.parse(server.requests[0]!.body).model).toBe('fake-model:free');

    // Free model works and handles omitted usage with local estimate!
    server.setMode({
      kind: 'ok',
      chunks: ['hello', ' world'],
      omitUsage: true,
      responseHeaders: {
        'x-ratelimit-limit-requests': '50',
        'x-ratelimit-remaining-requests': '41',
      },
    });
    const okEvents: string[] = [];
    for await (const ev of gateway.chat({
      task: 'code',
      model: 'openrouter/fake-model:free',
      build: (m) => ({
        model: m.model,
        messages: [{ role: 'user', parts: [{ type: 'text', text: 'hi' }] }],
      }),
    })) {
      okEvents.push(ev.type === 'error' ? `${ev.type}:${ev.code}:${ev.message}` : ev.type);
    }
    expect(okEvents).toContain('done');
    expect(usageRepo.listRecent(1)[0]!.tokensEstimated).toBe(true);

    // 429 with OpenRouter error.metadata.headers updates bucket cleanly.
    server.setMode({
      kind: 'rate_limit_429',
      bodyHeaders: {
        'x-ratelimit-limit-requests': '50',
        'x-ratelimit-remaining-requests': '0',
      },
    });
    for await (const _ev of gateway.chat({
      task: 'code',
      model: 'openrouter/fake-model:free',
      build: (m) => ({
        model: m.model,
        messages: [{ role: 'user', parts: [{ type: 'text', text: 'hi' }] }],
      }),
    })) {
      // drain
    }
    const after429 = tracker.getDetails(added.id)!;
    expect(after429.buckets.some((b) => b.dimension === 'requests' && b.remaining === 0)).toBe(
      true,
    );
    expect(JSON.stringify(after429)).not.toContain(SECRET);
  });
});
