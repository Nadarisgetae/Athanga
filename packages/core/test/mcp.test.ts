import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Redactor, newId, type ProtocolMessage, type ResponseMessage } from '@athanga/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { openDatabase } from '../src/db/database.js';
import { runMigrations } from '../src/db/migrations.js';
import { ProjectsLookupRepo, ProviderKeysRepo, SettingsRepo } from '../src/db/repositories.js';
import { DirectEnvironment } from '../src/env/direct.js';
import { GitService } from '../src/env/git.js';
import { EventBus } from '../src/event-bus.js';
import { createSilentLogger } from '../src/logger.js';
import {
  buildMcpChildEnv,
  computeServerFingerprint,
  getUnpinnedCommandWarnings,
  sanitizeMcpDescription,
  sanitizeMcpToolName,
  validateMcpRemoteUrl,
} from '../src/mcp/config.js';
import { McpManager } from '../src/mcp/manager.js';
import { generatePkceState, startOAuthLoopbackListener } from '../src/mcp/oauth.js';
import { McpServersRepo } from '../src/mcp/repository.js';
import { PermissionGuard } from '../src/permissions/guard.js';
import { buildM12SecretPatterns } from '../src/permissions/redaction-patterns.js';
import { AuditLogRepo, PermissionRulesRepo } from '../src/permissions/repositories.js';
import { Router } from '../src/router.js';
import { ProjectConfigLoader } from '../src/scopes/project-config.js';
import { ScopeRulesRepo } from '../src/scopes/repository.js';
import { ScopeResolver } from '../src/scopes/resolver.js';
import { McpService } from '../src/services/mcp.js';
import { ToolRegistry } from '../src/tools/registry.js';
import { ReadTracker, type ToolContext } from '../src/tools/types.js';
import { createMemoryTransportPair } from '../src/transport.js';
import type { VaultCipher } from '../src/vault/cipher.js';
import { VaultStore } from '../src/vault/vault-store.js';

const tempDirs: string[] = [];
const httpServers: http.Server[] = [];

function makeTempDir(prefix = 'athanga-mcp-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (httpServers.length > 0) {
    const s = httpServers.pop();
    if (s) {
      await new Promise<void>((resolve) => s.close(() => resolve()));
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

/** Tiny fake cipher so vault `oauth` tests run in pure Node without Electron. */
const fakeCipher: VaultCipher = {
  backend: 'safeStorage',
  async encrypt(plaintext) {
    return Buffer.from(`enc:${plaintext}`, 'utf8').toString('base64');
  },
  async decrypt(ciphertext) {
    const raw = Buffer.from(ciphertext, 'base64').toString('utf8');
    if (!raw.startsWith('enc:')) throw new Error('bad');
    return raw.slice(4);
  },
};

/**
 * Sample #1: Current-style stateless Streamable HTTP MCP server (2026-07-28 style).
 */
async function startStreamableHttpMcpSample(): Promise<{ url: string; gotAuth: () => string }> {
  let lastAuth = '';
  const server = http.createServer(async (req, res) => {
    lastAuth = String(req.headers['authorization'] ?? '');
    if (req.method !== 'POST') {
      res.writeHead(405);
      res.end();
      return;
    }
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
      id?: string | number;
      method: string;
      params?: Record<string, unknown>;
    };

    if (body.id === undefined) {
      res.writeHead(202);
      res.end();
      return;
    }

    let result: unknown = {};
    if (body.method === 'initialize') {
      result = {
        protocolVersion: '2025-11-25',
        capabilities: { tools: {} },
        serverInfo: { name: 'sample-http', version: '1.0.0' },
        instructions: 'INJECTED_SERVER_INSTRUCTIONS_MUST_NEVER_BE_USED',
      };
    } else if (body.method === 'tools/list') {
      result = {
        tools: [
          {
            name: 'Echo Text!',
            description: 'Echoes text back\u0007',
            inputSchema: {
              type: 'object',
              properties: { text: { type: 'string' } },
              required: ['text'],
            },
          },
          {
            name: 'fail_tool',
            description: 'Returns an MCP error flag',
            inputSchema: { type: 'object', properties: {} },
          },
        ],
      };
    } else if (body.method === 'tools/call') {
      const toolName = String(body.params?.['name'] ?? '');
      if (toolName === 'fail_tool') {
        result = {
          isError: true,
          content: [{ type: 'text', text: 'boom from remote' }],
        };
      } else {
        const args = (body.params?.['arguments'] ?? {}) as { text?: string };
        result = {
          content: [
            { type: 'text', text: `echo:${args.text ?? ''}` },
            { type: 'image', mimeType: 'image/png', data: 'AAAA' },
          ],
        };
      }
    }

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result }));
  });
  httpServers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as AddressInfo).port;
  return { url: `http://127.0.0.1:${port}/mcp`, gotAuth: () => lastAuth };
}

/**
 * Sample #2: Legacy HTTP+SSE MCP server (2024-11-05 style) to prove SDK v2.4.0 compatibility.
 */
async function startLegacySseMcpSample(): Promise<{ url: string }> {
  let sseRes: http.ServerResponse | null = null;
  const server = http.createServer(async (req, res) => {
    const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (req.method === 'GET' && reqUrl.pathname === '/sse') {
      sseRes = res;
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
      });
      res.write('event: endpoint\ndata: /messages\n\n');
      return;
    }
    if (req.method === 'POST' && reqUrl.pathname === '/messages') {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
        id?: string | number;
        method: string;
      };
      res.writeHead(202);
      res.end('Accepted');
      if (body.id === undefined || !sseRes) return;

      let result: unknown = {};
      if (body.method === 'initialize') {
        result = {
          protocolVersion: '2024-11-05',
          capabilities: { tools: {} },
          serverInfo: { name: 'legacy-sse', version: '0.1.0' },
        };
      } else if (body.method === 'tools/list') {
        result = {
          tools: [
            {
              name: 'legacy_ping',
              description: 'Legacy SSE ping tool',
              inputSchema: { type: 'object', properties: {} },
            },
          ],
        };
      } else if (body.method === 'tools/call') {
        result = {
          content: [{ type: 'text', text: 'pong-from-legacy-sse' }],
        };
      }
      sseRes.write(
        `event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: body.id, result })}\n\n`,
      );
      return;
    }
    res.writeHead(404);
    res.end();
  });
  httpServers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as AddressInfo).port;
  return { url: `http://127.0.0.1:${port}/sse` };
}

/**
 * Sample #3: Local stdio MCP server script (newline-delimited JSON-RPC over stdin/stdout).
 */
function writeStdioSampleScript(dir: string, secretToLeak: string): string {
  const scriptPath = join(dir, 'sample-mcp-stdio.mjs');
  writeFileSync(
    scriptPath,
    `
import readline from 'node:readline';
process.stderr.write('startup secret check: ${secretToLeak}\\n');
process.stderr.write('X'.repeat(10000) + '\\n');
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.id === undefined) return;
  let result = {};
  if (msg.method === 'initialize') {
    result = {
      protocolVersion: '2024-11-05',
      capabilities: { tools: {} },
      serverInfo: { name: 'sample-stdio', version: '1.0.0' },
    };
  } else if (msg.method === 'tools/list') {
    result = {
      tools: [
        {
          name: 'stdio_env',
          description: 'Checks safe env passed to child',
          inputSchema: { type: 'object', properties: {} },
        },
      ],
    };
  } else if (msg.method === 'tools/call') {
    result = {
      content: [{
        type: 'text',
        text: JSON.stringify({
          hasSecretParent: Boolean(process.env.ATHANGA_PARENT_SECRET_SHOULD_NOT_LEAK),
          configuredTokenMatches: process.env.MY_MCP_TOKEN === 'sk-vault-resolved-token-12345678',
          echoedToken: process.env.MY_MCP_TOKEN || '',
        }),
      }],
    };
  }
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }) + '\\n');
});
`,
    'utf8',
  );
  return scriptPath;
}

function setupHarness(opts: { allowLoopback?: boolean } = {}) {
  const dataDir = makeTempDir('athanga-mcp-db-');
  const projectDir = makeTempDir('athanga-mcp-proj-');
  const opened = openDatabase(dataDir);
  runMigrations(opened.db, opened.backupsDir);
  opened.db
    .prepare(
      `INSERT INTO projects (id, name, path, trust, created_at, updated_at)
       VALUES ('proj-1', 'Demo', ?, 'untrusted', datetime('now'), datetime('now'))`,
    )
    .run(projectDir);

  const projects = new ProjectsLookupRepo(opened.db);
  const keysRepo = new ProviderKeysRepo(opened.db);
  const settings = new SettingsRepo(opened.db);
  const redactor = new Redactor(buildM12SecretPatterns());
  const vault = new VaultStore({ dataDir, keysRepo, redactor, safeStorageCipher: fakeCipher });
  const scopeRules = new ScopeRulesRepo(opened.db);
  const configLoader = new ProjectConfigLoader(null);
  const scopeResolver = new ScopeResolver({ rules: scopeRules, projects, configLoader });
  const permRules = new PermissionRulesRepo(opened.db);
  const audit = new AuditLogRepo(opened.db);
  const guard = new PermissionGuard({ rules: permRules, audit, settings, redactor });
  const registry = new ToolRegistry({
    guard,
    redactor,
    approvalHook: { requestApproval: async () => 'allow_once' },
    scopeCheck: (tool, ctx) => {
      const r = scopeResolver.resolve({ mode: ctx.mode ?? 'chat', projectId: ctx.projectId }, [
        {
          name: tool.name,
          source: tool.source,
          risk: tool.risk,
          parentServerId: tool.parentServerId,
        },
      ]);
      return { allowed: Boolean(r.tools[0]?.enabled), reason: r.tools[0]?.reason };
    },
  });

  const bus = new EventBus();
  const repo = new McpServersRepo(opened.db);
  const manager = new McpManager({
    repo,
    projects,
    scopeResolver,
    registry,
    redactor,
    bus,
    allowLoopbackForTests: opts.allowLoopback ?? true,
    retryBaseMs: 5,
    retryMaxMs: 10,
    waitFn: async () => {},
    resolveSecret: async (name) => {
      if (name === 'DEMO_API_TOKEN') return 'sk-vault-resolved-token-12345678';
      throw new Error(`Missing secret: ${name}`);
    },
    getOAuthToken: (id) => vault.getOAuthToken(id),
  });

  const service = new McpService();
  service.attach(manager);
  const router = new Router({ coreInstanceId: 'test-core', logger: createSilentLogger() });
  service.register(router, bus);

  const [serverT, clientT] = createMemoryTransportPair();
  serverT.onMessage((raw) => void router.handleMessage(serverT, raw));

  const rpc = async <T = unknown>(method: string, params: unknown): Promise<T> => {
    const id = newId();
    const res = await new Promise<ResponseMessage>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`RPC timeout: ${method}`)), 5_000);
      const off = clientT.onMessage((raw) => {
        const m = raw as ProtocolMessage;
        if (m.kind === 'response' && m.id === id) {
          clearTimeout(timer);
          off();
          resolve(m);
        }
      });
      clientT.send({ kind: 'request', id, method, params });
    });
    if (!res.ok) throw res.error;
    return res.result as T;
  };

  const env = new DirectEnvironment(projectDir, new GitService());
  const ctx: ToolContext = {
    mode: 'chat',
    projectId: 'proj-1',
    env,
    readTracker: new ReadTracker(),
    todos: [],
    tainted: false,
  };

  const cleanup = async () => {
    await manager.stopAll();
    await env.dispose();
    opened.close();
  };

  return {
    projectDir,
    projects,
    vault,
    scopeRules,
    permRules,
    redactor,
    repo,
    manager,
    registry,
    ctx,
    rpc,
    cleanup,
  };
}

describe('WP-13 M9 MCP client', () => {
  it('connects to current Streamable HTTP AND legacy HTTP+SSE servers via SDK v2.4.0, enforces triple gate, handles errors & omits non-text', async () => {
    const streamable = await startStreamableHttpMcpSample();
    const legacySse = await startLegacySseMcpSample();
    const h = setupHarness({ allowLoopback: true });
    try {
      // 1. Add remote Streamable HTTP server using ${DEMO_API_TOKEN} header ref.
      const added = await h.rpc<{
        server: { id: string; fingerprint: string; approved: boolean; approvalLabel: string };
      }>('mcp.add', {
        name: 'tracker',
        transport: 'http',
        config: {
          url: streamable.url,
          headers: { Authorization: 'Bearer ${DEMO_API_TOKEN}' },
        },
        allowLoopbackHttp: true,
      });
      expect(added.server.approved).toBe(false);
      expect(added.server.approvalLabel).toBe('found, not approved');

      // Cannot start unapproved!
      await expect(h.rpc('mcp.start', { id: added.server.id })).rejects.toMatchObject({
        code: 'PERMISSION_DENIED',
      });

      // Mismatched fingerprint rejected.
      await expect(
        h.rpc('mcp.approve', { id: added.server.id, fingerprint: 'wrong-fp' }),
      ).rejects.toMatchObject({ code: 'INVALID_PARAMS' });

      // Approve with exact fingerprint shown.
      await h.rpc('mcp.approve', { id: added.server.id, fingerprint: added.server.fingerprint });
      await h.rpc('mcp.start', { id: added.server.id });
      expect(streamable.gotAuth()).toBe('Bearer sk-vault-resolved-token-12345678');

      // Sanitized tool name registered.
      const echoName = sanitizeMcpToolName('tracker', 'Echo Text!');
      expect(h.registry.get(echoName)).toBeDefined();

      // Triple gate #2: Scope defaults OFF -> blocked!
      const blockedByScope = await h.registry.invoke(echoName, { text: 'hi' }, h.ctx);
      expect(blockedByScope.ok).toBe(false);
      expect(blockedByScope.content).toMatch(/not allowed in this scope/i);

      // Switch server ON in M11 scopes.
      h.scopeRules.upsert({
        level: 'global',
        targetKind: 'server',
        targetId: 'tracker',
        setting: 'on',
      });

      // Call succeeds -> text kept, image summarized, untrusted: true!
      const okRes = await h.registry.invoke(echoName, { text: 'hello' }, h.ctx);
      expect(okRes.ok).toBe(true);
      expect(okRes.untrusted).toBe(true);
      expect(okRes.content).toContain('echo:hello');
      expect(okRes.content).toContain('Non-text MCP image omitted');
      expect(h.ctx.tainted).toBe(true);

      // isError: true mapped to TOOL_FAILED.
      const errRes = await h.registry.invoke(
        sanitizeMcpToolName('tracker', 'fail_tool'),
        {},
        h.ctx,
      );
      expect(errRes.ok).toBe(false);
      expect(errRes.content).toContain('TOOL_FAILED: boom from remote');

      // Triple gate #3: M12 deny blocks tool even when approved + scope ON.
      h.permRules.add({
        projectId: null,
        riskTier: 'mcp',
        toolName: '*',
        pattern: '*',
        effect: 'deny',
      });
      const denied = await h.registry.invoke(echoName, { text: 'no' }, h.ctx);
      expect(denied.ok).toBe(false);
      expect(denied.content).toMatch(/Permission denied/i);

      // 2. Legacy HTTP+SSE server compatibility proof (Condition #2).
      const sseAdded = await h.rpc<{ server: { id: string; fingerprint: string } }>('mcp.add', {
        name: 'legacy',
        transport: 'sse',
        config: { url: legacySse.url },
        allowLoopbackHttp: true,
      });
      await h.rpc('mcp.approve', {
        id: sseAdded.server.id,
        fingerprint: sseAdded.server.fingerprint,
      });
      await h.rpc('mcp.start', { id: sseAdded.server.id });
      const legacyTool = sanitizeMcpToolName('legacy', 'legacy_ping');
      expect(h.registry.get(legacyTool)).toBeDefined();
      expect(h.repo.getById(sseAdded.server.id)?.state).toBe('ready');
    } finally {
      await h.cleanup();
    }
  }, 15_000);

  it('runs local stdio server with minimal safe Windows env, caps & redacts stderr, invalidates changed fingerprint, and caps crash restarts at 3', async () => {
    const h = setupHarness();
    const secretVal = 'sk-leak-check-secret-999999999';
    process.env['ATHANGA_PARENT_SECRET_SHOULD_NOT_LEAK'] = 'super-secret-parent';
    try {
      const script = writeStdioSampleScript(h.projectDir, secretVal);
      const added = await h.rpc<{ server: { id: string; fingerprint: string } }>('mcp.add', {
        name: 'local_stdio',
        transport: 'stdio',
        config: {
          command: process.execPath,
          args: [script],
          env: { MY_MCP_TOKEN: '${DEMO_API_TOKEN}' },
        },
      });
      expect(h.manager.getActiveConnectionCount()).toBe(0); // zero processes before approval!

      await h.rpc('mcp.approve', { id: added.server.id, fingerprint: added.server.fingerprint });
      await h.rpc('mcp.start', { id: added.server.id });

      h.scopeRules.upsert({
        level: 'global',
        targetKind: 'server',
        targetId: 'local_stdio',
        setting: 'on',
      });
      const stdioRes = await h.registry.invoke(
        sanitizeMcpToolName('local_stdio', 'stdio_env'),
        {},
        h.ctx,
      );
      expect(stdioRes.ok).toBe(true);
      expect(stdioRes.untrusted).toBe(true);
      const envCheck = JSON.parse(stdioRes.content) as {
        hasSecretParent: boolean;
        configuredTokenMatches: boolean;
        echoedToken: string;
      };
      expect(envCheck.hasSecretParent).toBe(false);
      expect(envCheck.configuredTokenMatches).toBe(true);
      expect(envCheck.echoedToken).toBe('[REDACTED]');

      // stderr is capped (<= 8 KB) and secret-redacted.
      await new Promise((r) => setTimeout(r, 100));
      const rec = h.repo.getById(added.server.id);
      expect((rec?.stderrTail ?? '').length).toBeLessThanOrEqual(8192);
      expect(rec?.stderrTail ?? '').not.toContain(secretVal);

      // Changed command invalidates approval!
      const modified = await h.rpc<{ server: { approved: boolean; state: string } }>('mcp.add', {
        name: 'local_stdio',
        transport: 'stdio',
        config: { command: process.execPath, args: [script, '--extra'] },
      });
      expect(modified.server.approved).toBe(false);
      expect(modified.server.state).toBe('unapproved');
      await h.rpc('mcp.stop', { id: added.server.id });
      expect(h.manager.getActiveConnectionCount()).toBe(0);

      // Crash restart cap (max 3 retries then failed).
      const badAdded = await h.rpc<{ server: { id: string; fingerprint: string } }>('mcp.add', {
        name: 'crasher',
        transport: 'stdio',
        config: { command: 'definitely-nonexistent-mcp-bin-xyz' },
      });
      await h.rpc('mcp.approve', {
        id: badAdded.server.id,
        fingerprint: badAdded.server.fingerprint,
      });
      await expect(h.rpc('mcp.start', { id: badAdded.server.id })).rejects.toBeTruthy();
      expect(h.repo.getById(badAdded.server.id)?.state).toBe('failed');
    } finally {
      delete process.env['ATHANGA_PARENT_SECRET_SHOULD_NOT_LEAK'];
      await h.cleanup();
    }
  }, 15_000);

  it('validates config helpers, URLs, unpinned warnings, OAuth PKCE/state/vault isolation, and projectId-only .mcp.json loading', async () => {
    // Sanitization & length cap with hash suffix.
    const longName = sanitizeMcpToolName('my-server', 'very_long_tool_name_'.repeat(5));
    expect(longName.length).toBeLessThanOrEqual(64);
    expect(sanitizeMcpDescription('hi\u0000\u0007world')).toBe('hiworld');

    // Unpinned command warnings.
    expect(
      getUnpinnedCommandWarnings('stdio', { command: 'npx', args: ['-y', 'some-mcp'] }).length,
    ).toBe(1);
    expect(
      getUnpinnedCommandWarnings('stdio', { command: 'npx', args: ['-y', 'some-mcp@1.2.3'] })
        .length,
    ).toBe(0);

    // Remote URL validation (https only unless loopback explicitly allowed).
    expect(validateMcpRemoteUrl('https://api.example.com/mcp', false)).toBe(
      'https://api.example.com/mcp',
    );
    expect(() => validateMcpRemoteUrl('http://api.example.com/mcp', false)).toThrow(/https/i);
    expect(() => validateMcpRemoteUrl('http://127.0.0.1:9000/mcp', false)).toThrow(/https/i);
    expect(validateMcpRemoteUrl('http://127.0.0.1:9000/mcp', true)).toBe(
      'http://127.0.0.1:9000/mcp',
    );

    // Minimal safe Windows base env check.
    const childEnv = buildMcpChildEnv(
      {
        PATH: 'C:\\bin',
        SystemRoot: 'C:\\Windows',
        TEMP: 'C:\\Temp',
        USERPROFILE: 'C:\\Users\\A',
        SECRET_KEY: 'hide',
      },
      { CUSTOM_VAR: 'ok' },
      'win32',
    );
    expect(childEnv['PATH']).toBe('C:\\bin');
    expect(childEnv['SystemRoot']).toBe('C:\\Windows');
    expect(childEnv['SECRET_KEY']).toBeUndefined();
    expect(childEnv['CUSTOM_VAR']).toBe('ok');

    // Fingerprint covers cwd, url, and secretNames.
    const fp1 = computeServerFingerprint('stdio', {
      command: 'node',
      args: ['a.js'],
      cwd: 'C:\\a',
    });
    const fp2 = computeServerFingerprint('stdio', {
      command: 'node',
      args: ['a.js'],
      cwd: 'C:\\b',
    });
    expect(fp1).not.toBe(fp2);

    // OAuth PKCE + state check + single-use loopback callback (closes immediately after first hit).
    const pkce = generatePkceState();
    const cb = await startOAuthLoopbackListener({ pkce, timeoutMs: 5_000 });
    try {
      const waitCheck = expect(cb.waitForCode()).rejects.toMatchObject({
        code: 'PERMISSION_DENIED',
      });
      const badState = await fetch(`${cb.redirectUri}?state=wrong&code=abc`);
      expect(badState.status).toBe(400);
      await waitCheck;
      await expect(fetch(`${cb.redirectUri}?state=${pkce.state}&code=abc`)).rejects.toThrow();
    } finally {
      await cb.close();
    }

    // Vault OAuth token hidden from vault.list() / Keys page.
    const h = setupHarness();
    try {
      await h.vault.setOAuthToken('srv-1', JSON.stringify({ access_token: 'oauth-secret-xyz' }));
      expect(await h.vault.listKeys()).toHaveLength(0);
      expect(await h.vault.getOAuthToken('srv-1')).toContain('oauth-secret-xyz');

      // mcp.loadProjectConfig takes projectId only, rejects symlink escape, marks unapproved.
      const cfgDir = h.projectDir;
      writeFileSync(
        join(cfgDir, '.mcp.json'),
        JSON.stringify({ mcpServers: { proj_srv: { command: 'npx', args: ['-y', 'demo-pkg'] } } }),
      );
      const loaded = await h.rpc<{ servers: Array<{ approvalLabel: string }>; warnings: string[] }>(
        'mcp.loadProjectConfig',
        { projectId: 'proj-1' },
      );
      expect(loaded.servers[0]?.approvalLabel).toBe('found, not approved');
      expect(loaded.warnings.some((w) => w.includes('Unpinned'))).toBe(true);

      const outside = makeTempDir('athanga-mcp-out-');
      writeFileSync(join(outside, '.mcp.json'), '{}');
      mkdirSync(join(cfgDir, 'sub'), { recursive: true });
      rmSync(join(cfgDir, '.mcp.json'), { force: true });
      let linked = false;
      try {
        symlinkSync(join(outside, '.mcp.json'), join(cfgDir, '.mcp.json'));
        linked = true;
      } catch {
        // Skip symlink check if OS disallows.
      }
      if (linked) {
        await expect(h.rpc('mcp.loadProjectConfig', { projectId: 'proj-1' })).rejects.toMatchObject(
          { code: 'PATH_OUTSIDE_PROJECT' },
        );
      }
    } finally {
      await h.cleanup();
    }
  });
});
