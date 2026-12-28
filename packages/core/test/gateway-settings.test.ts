import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startFakeProvider, type FakeProviderServer } from '@athanga/fake-provider';
import { newId, type ProtocolMessage, type ResponseMessage } from '@athanga/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { CoreHost } from '../src/host.js';
import { createMemoryTransportPair } from '../src/transport.js';

const tempDirs: string[] = [];
const servers: FakeProviderServer[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'athanga-gws-cfg-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (servers.length > 0) {
    await servers.pop()?.close();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

async function sendRpc(
  client: ReturnType<typeof createMemoryTransportPair>[1],
  method: string,
  params: unknown,
): Promise<ResponseMessage> {
  const id = newId();
  return new Promise<ResponseMessage>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`RPC timeout: ${method}`)), 3_000);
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

function startHost(dir: string): CoreHost {
  return new CoreHost({
    allowLoopbackProvidersForTests: true,
    controlPort: {
      send() {},
      onMessage(cb) {
        cb({ kind: 'paths', dataDir: dir, logsDir: join(dir, 'logs') });
      },
    },
  });
}

describe('WP-06 vault & gateway config RPCs', () => {
  it('supports vault.setEnabled, vault.reorder, strict range validation, live apply without restart, and persistence', async () => {
    const fake = await startFakeProvider({ kind: 'rate_limit_429', retryAfterSeconds: 0 });
    servers.push(fake);

    const dir = makeTempDir();
    const host1 = startHost(dir);
    const [coreEnd1, client1] = createMemoryTransportPair();
    host1.attachTransport(coreEnd1);

    await sendRpc(client1, 'vault.setPassword', { password: 'vault-pass-test' });
    await sendRpc(client1, 'providers.add', {
      id: 'local-429',
      name: 'Local 429',
      dialect: 'openai-chat',
      baseUrl: `${fake.url}/v1`,
    });

    const k1 = await sendRpc(client1, 'vault.add', {
      provider: 'local-429',
      label: 'first',
      key: 'fake-key-1111',
    });
    const k2 = await sendRpc(client1, 'vault.add', {
      provider: 'local-429',
      label: 'second',
      key: 'fake-key-2222',
    });
    const id1 = k1.ok ? (k1.result as { id: string }).id : '';
    const id2 = k2.ok ? (k2.result as { id: string }).id : '';

    // Reorder puts k2 first.
    const reordered = await sendRpc(client1, 'vault.reorder', { orderedKeyIds: [id2, id1] });
    expect(reordered.ok).toBe(true);
    const listAfterReorder = await sendRpc(client1, 'vault.list', {});
    expect(
      listAfterReorder.ok &&
        (listAfterReorder.result as { keys: Array<{ id: string }> }).keys.map((k) => k.id),
    ).toEqual([id2, id1]);

    // Disable k1 -> reflects immediately in gateway.status().
    expect((await sendRpc(client1, 'vault.setEnabled', { keyId: id1, enabled: false })).ok).toBe(
      true,
    );
    const status = await sendRpc(client1, 'gateway.status', {});
    expect(
      status.ok &&
        (status.result as { keys: Array<{ keyId: string; state: string }> }).keys.find(
          (k) => k.keyId === id1,
        )?.state,
    ).toBe('disabled');

    // Out-of-range values rejected with INVALID_PARAMS.
    for (const bad of [
      { retries: 11 },
      { retries: -1 },
      { firstByteTimeoutMs: 100 },
      { stallTimeoutMs: 500 },
      { maxTotalWaitMs: 1000 },
    ]) {
      const res = await sendRpc(client1, 'gateway.setConfig', bad);
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.error.code).toBe('INVALID_PARAMS');
      }
    }

    // Apply retries = 1 LIVE without restarting Core.
    const updated = await sendRpc(client1, 'gateway.setConfig', {
      retries: 1,
      firstByteTimeoutMs: 5_000,
      stallTimeoutMs: 4_000,
      maxTotalWaitMs: 60_000,
      priorityModels: { fast: 'local-429/m-test' },
    });
    expect(updated.ok).toBe(true);

    const gw = host1.gatewayService.getGateway()!;
    gw.catalog.replace([
      {
        provider: 'local-429',
        model: 'm-test',
        name: 'Test',
        contextTokens: 8192,
        maxOutputTokens: 1024,
        tools: false,
        parallelTools: false,
        vision: false,
        json: false,
        fim: false,
        quality: 'basic',
        speed: 'fast',
        tokenizer: 'cl100k',
        limits: {},
        purposes: ['chat'],
        source: 'user',
      },
    ]);

    for await (const _ of gw.chat({
      task: 'fast',
      build: (m) => ({
        model: m.model,
        messages: [{ role: 'user', parts: [{ type: 'text', text: 'hi' }] }],
      }),
    })) {
      // drain
    }
    // 1 initial attempt + 1 retry = 2 requests (proves live update without restart!).
    expect(fake.requests).toHaveLength(2);

    await host1.shutdown();

    // Simulate Core restart -> saved config persists.
    const host2 = startHost(dir);
    const [coreEnd2, client2] = createMemoryTransportPair();
    host2.attachTransport(coreEnd2);

    const cfgAfterRestart = await sendRpc(client2, 'gateway.getConfig', {});
    expect(cfgAfterRestart.ok).toBe(true);
    if (cfgAfterRestart.ok) {
      expect(cfgAfterRestart.result).toMatchObject({
        retries: 1,
        firstByteTimeoutMs: 5_000,
        stallTimeoutMs: 4_000,
        maxTotalWaitMs: 60_000,
        priorityModels: { fast: 'local-429/m-test' },
      });
    }

    await host2.shutdown();
  });
});
