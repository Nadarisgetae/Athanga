import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { newId, type ProtocolMessage, type ResponseMessage } from '@athanga/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { CoreHost } from '../src/host.js';
import { createMemoryTransportPair } from '../src/transport.js';

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const d = tempDirs.pop();
    if (d) rmSync(d, { recursive: true, force: true });
  }
});

async function createCore() {
  const root = mkdtempSync(join(tmpdir(), 'athanga-wp15-'));
  tempDirs.push(root);
  const dataDir = join(root, 'data');
  const logsDir = join(root, 'logs');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(logsDir, { recursive: true });

  let sendCtrl: ((m: unknown) => void) | null = null;
  const host = new CoreHost({
    controlPort: {
      send: () => undefined,
      onMessage: (cb) => {
        sendCtrl = cb;
      },
    },
  });
  const [server, client] = createMemoryTransportPair();
  host.attachTransport(server);
  sendCtrl?.({ kind: 'paths', dataDir, logsDir });
  await new Promise((r) => setTimeout(r, 40));

  const rpc = async <T = unknown>(method: string, params: Record<string, unknown> = {}) => {
    const id = newId();
    const res = await new Promise<ResponseMessage>((resolve, reject) => {
      const t = setTimeout(() => reject(new Error(`timeout: ${method}`)), 5_000);
      const off = client.onMessage((raw) => {
        const m = raw as ProtocolMessage;
        if (m.kind === 'response' && m.id === id) {
          clearTimeout(t);
          off();
          resolve(m);
        }
      });
      client.send({ kind: 'request', id, method, params });
    });
    if (!res.ok) throw new Error(`${res.error.code}: ${res.error.message}`);
    return res.result as T;
  };

  return { host, rpc };
}

describe('WP-15 Core additions', () => {
  it('exposes read-only projects.list with trust status and returns parentServerId/parentPluginId in scopes.resolve', async () => {
    const { host, rpc } = await createCore();
    try {
      const db = (
        host as unknown as {
          database: { db: { prepare: (s: string) => { run: (...a: unknown[]) => void } } };
        }
      ).database.db;
      const now = new Date().toISOString();
      db.prepare(
        'INSERT INTO projects (id, name, path, trust, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
      ).run('p-untrusted', 'Alpha Untrusted', 'C:\\alpha', 'untrusted', now, now);
      db.prepare(
        'INSERT INTO projects (id, name, path, trust, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
      ).run('p-trusted', 'Beta Trusted', 'C:\\beta', 'trusted', now, now);

      const listRes = await rpc<{
        projects: Array<{ id: string; name: string; path: string; trust: string }>;
      }>('projects.list', {});
      expect(listRes.projects).toEqual([
        { id: 'p-untrusted', name: 'Alpha Untrusted', path: 'C:\\alpha', trust: 'untrusted' },
        { id: 'p-trusted', name: 'Beta Trusted', path: 'C:\\beta', trust: 'trusted' },
      ]);

      // Register a synthetic MCP tool with parentServerId & parentPluginId and verify scopes.resolve exposes them.
      host.getToolRegistry()!.register({
        name: 'mcp__srv__ping',
        description: 'Ping',
        source: 'mcp',
        risk: 'network',
        parentServerId: 'srv',
        parentPluginId: 'plug-1',
        inputSchema: { type: 'object', properties: {} },
        async run() {
          return { ok: true, content: 'pong', untrusted: false };
        },
      });
      const resolved = await rpc<{
        tools: Array<{ name: string; parentServerId?: string; parentPluginId?: string }>;
      }>('scopes.resolve', { mode: 'chat', projectId: 'p-trusted' });
      const tool = resolved.tools.find((t) => t.name === 'mcp__srv__ping');
      expect(tool?.parentServerId).toBe('srv');
      expect(tool?.parentPluginId).toBe('plug-1');
    } finally {
      await host.shutdown();
    }
  });

  it('paginates permissions.listAudit at 200 by default and filters inside Core', async () => {
    const { host, rpc } = await createCore();
    try {
      const db = (
        host as unknown as {
          database: { db: { prepare: (s: string) => { run: (...a: unknown[]) => void } } };
        }
      ).database.db;
      const stmt = db.prepare(
        `INSERT INTO audit_log (id, project_id, run_id, source, tool_name, risk_tier, target, input_summary, decision, matched_rule_id, reason, tainted, created_at)
         VALUES (?, NULL, NULL, 'agent', ?, 'execute', ?, '', ?, NULL, ?, 0, ?)`,
      );
      for (let i = 0; i < 205; i += 1) {
        const decision = i === 10 ? 'deny' : 'allow';
        const target = i === 10 ? 'secret-special-target' : `cmd-${i}`;
        stmt.run(
          `aud-${i}`,
          'Bash',
          target,
          decision,
          decision === 'deny' ? 'explicit rule' : 'allowed',
          new Date(Date.UTC(2026, 11, 1, 0, 0, i)).toISOString(),
        );
      }

      const page1 = await rpc<{
        entries: Array<{ id: string }>;
        hasMore: boolean;
        nextOffset: number | null;
      }>('permissions.listAudit', {});
      expect(page1.entries).toHaveLength(200);
      expect(page1.hasMore).toBe(true);
      expect(page1.nextOffset).toBe(200);

      const page2 = await rpc<{
        entries: Array<{ id: string }>;
        hasMore: boolean;
        nextOffset: number | null;
      }>('permissions.listAudit', { offset: page1.nextOffset! });
      expect(page2.entries).toHaveLength(5);
      expect(page2.hasMore).toBe(false);
      expect(page2.nextOffset).toBeNull();

      const filtered = await rpc<{ entries: Array<{ id: string; decision: string }> }>(
        'permissions.listAudit',
        { decision: 'deny', query: 'secret-special' },
      );
      expect(filtered.entries).toHaveLength(1);
      expect(filtered.entries[0]?.id).toBe('aud-10');
    } finally {
      await host.shutdown();
    }
  });
});
