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
  const dir = mkdtempSync(join(tmpdir(), 'athanga-gws-'));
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

describe('GatewayService RPC', () => {
  it('lists built-in providers/dialects, enforces https://, and tests a key via fake-provider', async () => {
    const fake = await startFakeProvider({ kind: 'ok', chunks: ['ok'] });
    servers.push(fake);

    const dir = makeTempDir();
    const host = new CoreHost({
      allowLoopbackProvidersForTests: true,
      controlPort: {
        send() {},
        onMessage(cb) {
          cb({ kind: 'paths', dataDir: dir, logsDir: join(dir, 'logs') });
        },
      },
    });
    const [coreEnd, clientEnd] = createMemoryTransportPair();
    host.attachTransport(coreEnd);

    const list = await sendRpc(clientEnd, 'providers.list', {});
    expect(list.ok).toBe(true);
    if (list.ok) {
      const data = list.result as { providers: Array<{ id: string }>; dialects: string[] };
      expect(data.providers.some((p) => p.id === 'groq')).toBe(true);
      expect(data.dialects).toContain('anthropic-messages');
      expect(data.dialects).toContain('gemini-native');
      expect(data.dialects).toContain('custom-http');
    }

    const insecure = await sendRpc(clientEnd, 'providers.add', {
      id: 'bad-http',
      name: 'Insecure',
      dialect: 'openai-chat',
      baseUrl: 'http://evil.example.com/v1',
    });
    expect(insecure.ok).toBe(false);

    const added = await sendRpc(clientEnd, 'providers.add', {
      id: 'local-fake',
      name: 'Local Fake',
      dialect: 'openai-chat',
      baseUrl: `${fake.url}/v1`,
    });
    expect(added.ok).toBe(true);

    await sendRpc(clientEnd, 'vault.setPassword', { password: 'test-password' });
    const keyRes = await sendRpc(clientEnd, 'vault.add', {
      provider: 'local-fake',
      label: 'k1',
      key: 'fake-key-1234',
    });
    expect(keyRes.ok).toBe(true);

    const tested = await sendRpc(clientEnd, 'providers.test', {
      providerId: 'local-fake',
      model: 'fake-model',
    });
    expect(tested.ok).toBe(true);
    if (tested.ok) {
      expect(tested.result).toMatchObject({ ok: true, chat: true, streaming: true });
    }

    const status = await sendRpc(clientEnd, 'gateway.status', {});
    expect(status.ok).toBe(true);
    if (status.ok) {
      expect((status.result as { keys: Array<{ state: string }> }).keys[0]?.state).toBe('ready');
    }

    const catalog = await sendRpc(clientEnd, 'gateway.catalog', {});
    expect(catalog.ok && (catalog.result as { models: unknown[] }).models.length).toBeGreaterThan(
      0,
    );

    await host.shutdown();
  });
});
