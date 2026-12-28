import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Redactor, newId, type ProtocolMessage, type ResponseMessage } from '@athanga/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { openDatabase } from '../src/db/database.js';
import { runMigrations } from '../src/db/migrations.js';
import { ProjectsLookupRepo, SettingsRepo } from '../src/db/repositories.js';
import { DirectEnvironment } from '../src/env/direct.js';
import { GitService } from '../src/env/git.js';
import { FileWatcherService } from '../src/env/watcher.js';
import { EventBus } from '../src/event-bus.js';
import { PermissionGuard } from '../src/permissions/guard.js';
import { AuditLogRepo, PermissionRulesRepo } from '../src/permissions/repositories.js';
import { createSilentLogger } from '../src/logger.js';
import { Router } from '../src/router.js';
import { MAX_PROJECT_CONFIG_BYTES, ProjectConfigLoader } from '../src/scopes/project-config.js';
import { ScopeRulesRepo } from '../src/scopes/repository.js';
import { ScopeResolver } from '../src/scopes/resolver.js';
import type { ScopeItemRef } from '../src/scopes/types.js';
import { ScopesService } from '../src/services/scopes.js';
import { ToolRegistry } from '../src/tools/registry.js';
import { ReadTracker, type Tool, type ToolContext } from '../src/tools/types.js';
import { createMemoryTransportPair } from '../src/transport.js';

const tempDirs: string[] = [];

function makeTempDir(prefix = 'athanga-scopes-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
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

function makeFakeTool(opts: Partial<Tool> & { name: string }): Tool {
  return {
    name: opts.name,
    description: opts.name,
    inputSchema: { type: 'object', properties: {} },
    risk: opts.risk ?? 'read',
    source: opts.source ?? 'builtin',
    ...(opts.parentServerId ? { parentServerId: opts.parentServerId } : {}),
    ...(opts.parentPluginId ? { parentPluginId: opts.parentPluginId } : {}),
    run: async () => ({ ok: true, content: `ran ${opts.name}`, untrusted: false }),
  };
}

function setup() {
  const dbDir = makeTempDir('athanga-sc-db-');
  const projectDir = makeTempDir('athanga-sc-proj-');
  const opened = openDatabase(dbDir);
  runMigrations(opened.db, opened.backupsDir);

  opened.db
    .prepare(
      `INSERT INTO projects (id, name, path, trust, created_at, updated_at)
       VALUES ('proj-1', 'Demo', ?, 'untrusted', datetime('now'), datetime('now'))`,
    )
    .run(projectDir);

  const projects = new ProjectsLookupRepo(opened.db);
  const rules = new ScopeRulesRepo(opened.db);
  const watcher = new FileWatcherService({ debounceMs: 30 });
  const configLoader = new ProjectConfigLoader(watcher);
  const resolver = new ScopeResolver({ rules, projects, configLoader });

  const redactor = new Redactor();
  const guard = new PermissionGuard({
    rules: new PermissionRulesRepo(opened.db),
    audit: new AuditLogRepo(opened.db),
    settings: new SettingsRepo(opened.db),
    redactor,
  });
  const registry = new ToolRegistry({
    guard,
    redactor,
    scopeCheck: (tool, ctx) => {
      const res = resolver.resolve(
        {
          mode: ctx.mode ?? 'chat',
          projectId: ctx.projectId,
          agentId: ctx.agentId,
          threadId: ctx.threadId,
          agentAllowedTools: ctx.agentAllowedTools,
        },
        [
          {
            name: tool.name,
            source: tool.source,
            risk: tool.risk,
            parentServerId: tool.parentServerId,
            parentPluginId: tool.parentPluginId,
          },
        ],
      );
      const first = res.tools[0];
      return first ? { allowed: first.enabled, reason: first.reason } : { allowed: false };
    },
  });

  const router = new Router({ coreInstanceId: 'test-core', logger: createSilentLogger() });
  const bus = new EventBus();
  const service = new ScopesService();
  service.attach({ rules, projects, configLoader, resolver, registry });
  service.register(router, bus);

  const [serverT, clientT] = createMemoryTransportPair();
  serverT.onMessage((raw) => {
    void router.handleMessage(serverT, raw);
  });

  const rpc = async <T = unknown>(method: string, params: unknown): Promise<T> => {
    const id = newId();
    const res = await new Promise<ResponseMessage>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`RPC timeout: ${method}`)), 3_000);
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
  const cleanup = async () => {
    configLoader.dispose();
    watcher.closeAll();
    await env.dispose();
    opened.close();
  };

  return { projectDir, projects, rules, configLoader, resolver, registry, env, rpc, cleanup };
}

describe('WP-12 M11 Scope resolver', () => {
  it('matches the Master Plan example table and enforces global block everywhere', async () => {
    const s = setup();
    try {
      const items: ScopeItemRef[] = [
        { name: 'github_list', source: 'mcp', risk: 'network', parentServerId: 'github' },
        { name: 'Bash', source: 'builtin', risk: 'execute' },
        { name: 'evil_fn', source: 'plugin', risk: 'execute', parentPluginId: 'untrusted-plugin' },
        { name: 'Read', source: 'builtin', risk: 'read' },
        { name: 'new_mcp_tool', source: 'mcp', risk: 'read', parentServerId: 'new-srv' },
      ];

      // GitHub server: Global On, Chat Inherit, Project Off -> Off
      s.rules.upsert({ level: 'global', targetKind: 'server', targetId: 'github', setting: 'on' });
      s.rules.upsert({
        level: 'project',
        scopeId: 'proj-1',
        targetKind: 'server',
        targetId: 'github',
        setting: 'off',
      });

      // Shell tool: Global On, Chat Off, Project Inherit -> Off
      s.rules.upsert({ level: 'global', targetKind: 'tool', targetId: 'Bash', setting: 'on' });
      s.rules.upsert({
        level: 'mode',
        scopeId: 'chat',
        targetKind: 'tool',
        targetId: 'Bash',
        setting: 'off',
      });

      // Untrusted plugin: Global Block, Chat Inherit, Project On (plus tool/thread On!) -> Off
      s.rules.upsert({
        level: 'global',
        targetKind: 'plugin',
        targetId: 'untrusted-plugin',
        setting: 'block',
      });
      s.rules.upsert({
        level: 'project',
        scopeId: 'proj-1',
        targetKind: 'plugin',
        targetId: 'untrusted-plugin',
        setting: 'on',
      });
      s.rules.upsert({
        level: 'thread',
        scopeId: 't-1',
        targetKind: 'tool',
        targetId: 'evil_fn',
        setting: 'on',
      });

      const resolved = s.resolver.resolve(
        { mode: 'chat', projectId: 'proj-1', threadId: 't-1' },
        items,
      );
      const byName = new Map(resolved.tools.map((t) => [t.name, t]));

      expect(byName.get('github_list')?.enabled).toBe(false);
      expect(byName.get('github_list')?.reason).toBe('off: set by project (db)');

      expect(byName.get('Bash')?.enabled).toBe(false);
      expect(byName.get('Bash')?.reason).toBe('off: set by chat mode');

      expect(byName.get('evil_fn')?.enabled).toBe(false);
      expect(byName.get('evil_fn')?.reason).toContain('blocked globally');

      // Defaults: builtin read On, new MCP server tool Off.
      expect(byName.get('Read')?.enabled).toBe(true);
      expect(byName.get('Read')?.reason).toBe('on: default for builtin');
      expect(byName.get('new_mcp_tool')?.enabled).toBe(false);
      expect(byName.get('new_mcp_tool')?.reason).toBe('off: default for mcp');

      // Block cannot be placed below global level.
      await expect(
        s.rpc('scopes.setRule', {
          level: 'project',
          scopeId: 'proj-1',
          targetKind: 'tool',
          targetId: 'Read',
          setting: 'block',
        }),
      ).rejects.toMatchObject({ code: 'INVALID_PARAMS' });
    } finally {
      await s.cleanup();
    }
  });

  it('enforces plugin < server < tool, agent < thread, DB beats config.json, and agent tools only narrow', async () => {
    const s = setup();
    try {
      s.projects.setTrust('proj-1', 'trusted');
      const cfgDir = join(s.projectDir, '.athanga');
      mkdirSync(cfgDir, { recursive: true });
      writeFileSync(
        join(cfgDir, 'config.json'),
        JSON.stringify({
          version: 1,
          scopes: {
            Read: 'off',
            Write: 'off',
          },
        }),
      );

      // DB project rule beats config.json for Read!
      s.rules.upsert({
        level: 'project',
        scopeId: 'proj-1',
        targetKind: 'tool',
        targetId: 'Read',
        setting: 'on',
      });

      const items: ScopeItemRef[] = [
        { name: 'Read', source: 'builtin', risk: 'read' },
        { name: 'Write', source: 'builtin', risk: 'write' },
        {
          name: 'p_tool',
          source: 'plugin',
          risk: 'read',
          parentPluginId: 'plug-a',
          parentServerId: 'srv-a',
        },
      ];

      // Same-level specificity: plugin Off < server On < tool Off (tool wins).
      s.rules.upsert({ level: 'global', targetKind: 'plugin', targetId: 'plug-a', setting: 'off' });
      s.rules.upsert({ level: 'global', targetKind: 'server', targetId: 'srv-a', setting: 'on' });
      s.rules.upsert({ level: 'global', targetKind: 'tool', targetId: 'p_tool', setting: 'off' });

      // Agent vs Thread: agent On, thread Off -> thread wins.
      s.rules.upsert({
        level: 'agent',
        scopeId: 'a1',
        targetKind: 'tool',
        targetId: 'p_tool',
        setting: 'on',
      });
      s.rules.upsert({
        level: 'thread',
        scopeId: 't1',
        targetKind: 'tool',
        targetId: 'p_tool',
        setting: 'off',
      });

      const r1 = s.resolver.resolve(
        { mode: 'agent', projectId: 'proj-1', agentId: 'a1', threadId: 't1' },
        items,
      );
      expect(r1.tools.find((t) => t.name === 'Read')?.enabled).toBe(true);
      expect(r1.reasons['Read']).toBe('on: set by project (db)');
      expect(r1.tools.find((t) => t.name === 'Write')?.enabled).toBe(false);
      expect(r1.reasons['Write']).toBe('off: set by project (config.json)');
      expect(r1.tools.find((t) => t.name === 'p_tool')?.enabled).toBe(false);
      expect(r1.reasons['p_tool']).toBe('off: set by thread');

      // Agent allow-list only narrows, never widens Write (which is off in config.json).
      const r2 = s.resolver.resolve(
        { mode: 'agent', projectId: 'proj-1', agentAllowedTools: ['Write'] },
        items,
      );
      expect(r2.tools.find((t) => t.name === 'Write')?.enabled).toBe(false);
      expect(r2.tools.find((t) => t.name === 'Read')?.enabled).toBe(false);
      expect(r2.reasons['Read']).toBe('off: narrowed by agent tools list');
    } finally {
      await s.cleanup();
    }
  });

  it('prevents untrusted projects from enabling runnable items via config.json or setRule', async () => {
    const s = setup();
    try {
      const cfgDir = join(s.projectDir, '.athanga');
      mkdirSync(cfgDir, { recursive: true });
      writeFileSync(
        join(cfgDir, 'config.json'),
        JSON.stringify({
          version: 1,
          scopes: {
            mcp_exec: 'on',
            Read: 'off',
          },
        }),
      );

      s.registry.register(makeFakeTool({ name: 'mcp_exec', source: 'mcp', risk: 'execute' }));
      s.registry.register(makeFakeTool({ name: 'Read', source: 'builtin', risk: 'read' }));

      // Untrusted config.json cannot turn ON mcp_exec, CAN turn OFF Read.
      const res = await s.rpc<{
        enabledNames: string[];
        reasons: Record<string, string>;
        warnings: string[];
      }>('scopes.resolve', { mode: 'chat', projectId: 'proj-1' });
      expect(res.enabledNames).not.toContain('mcp_exec');
      expect(res.enabledNames).not.toContain('Read');
      expect(res.warnings.some((w) => w.includes('untrusted'))).toBe(true);

      // setRule refuses turning ON runnable items in an untrusted project until trusted.
      await expect(
        s.rpc('scopes.setRule', {
          level: 'project',
          scopeId: 'proj-1',
          targetKind: 'tool',
          targetId: 'mcp_exec',
          setting: 'on',
        }),
      ).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });

      // Once trusted, setRule succeeds and applies live without restart!
      s.projects.setTrust('proj-1', 'trusted');
      await s.rpc('scopes.setRule', {
        level: 'project',
        scopeId: 'proj-1',
        targetKind: 'tool',
        targetId: 'mcp_exec',
        setting: 'on',
      });
      const afterTrust = await s.rpc<{ enabledNames: string[] }>('scopes.resolve', {
        mode: 'chat',
        projectId: 'proj-1',
      });
      expect(afterTrust.enabledNames).toContain('mcp_exec');
    } finally {
      await s.cleanup();
    }
  });

  it('rejects forbidden/oversized/invalid config.json, invalidates cache via FileWatcher, ignores stale rules, and applies live in ToolRegistry', async () => {
    const s = setup();
    try {
      const cfgDir = join(s.projectDir, '.athanga');
      const cfgPath = join(cfgDir, 'config.json');
      mkdirSync(cfgDir, { recursive: true });

      // Forbidden keys/trust/permissions fields rejected with warning.
      writeFileSync(
        cfgPath,
        JSON.stringify({ version: 1, apiKey: 'sk-nope', trust: 'trusted', permissions: {} }),
      );
      const bad1 = await s.rpc<{ config: unknown; warnings: string[] }>(
        'scopes.loadProjectConfig',
        {
          projectId: 'proj-1',
        },
      );
      expect(bad1.config).toBeNull();
      expect(bad1.warnings.length).toBeGreaterThan(0);

      // Oversized > 64 KB rejected with warning.
      writeFileSync(
        cfgPath,
        JSON.stringify({ version: 1, pad: 'x'.repeat(MAX_PROJECT_CONFIG_BYTES + 100) }),
      );
      s.configLoader.invalidate(s.projectDir);
      const bad2 = await s.rpc<{ config: unknown; warnings: string[] }>(
        'scopes.loadProjectConfig',
        {
          projectId: 'proj-1',
        },
      );
      expect(bad2.config).toBeNull();
      expect(bad2.warnings[0]).toMatch(/exceeds/i);

      // Valid config loaded and cached, then changed on disk -> FileWatcher invalidates cache!
      writeFileSync(cfgPath, JSON.stringify({ version: 1, scopes: { Read: 'off' } }));
      s.configLoader.invalidate(s.projectDir);
      const ok1 = await s.rpc<{ config: { scopes: Record<string, string> } | null }>(
        'scopes.loadProjectConfig',
        { projectId: 'proj-1' },
      );
      expect(ok1.config?.scopes['Read']).toBe('off');

      writeFileSync(cfgPath, JSON.stringify({ version: 1, scopes: { Read: 'on' } }));
      await new Promise((r) => setTimeout(r, 250));
      const ok2 = await s.rpc<{ config: { scopes: Record<string, string> } | null }>(
        'scopes.loadProjectConfig',
        { projectId: 'proj-1' },
      );
      expect(ok2.config?.scopes['Read']).toBe('on');

      // Symlink escape rejected when loading config by projectId.
      const outside = makeTempDir('athanga-sc-out-');
      writeFileSync(join(outside, 'config.json'), JSON.stringify({ version: 1 }));
      rmSync(cfgPath, { force: true });
      let linkOk = false;
      try {
        symlinkSync(join(outside, 'config.json'), cfgPath);
        linkOk = true;
      } catch {
        // Windows without Developer Mode may disallow file symlinks.
      }
      if (linkOk) {
        s.configLoader.invalidate(s.projectDir);
        await expect(
          s.rpc('scopes.loadProjectConfig', { projectId: 'proj-1' }),
        ).rejects.toMatchObject({ code: 'PATH_OUTSIDE_PROJECT' });
      }

      // Stale rule for removed tool ignored cleanly.
      s.rules.upsert({
        level: 'global',
        targetKind: 'tool',
        targetId: 'deleted_tool',
        setting: 'off',
      });
      const rStale = await s.rpc<{ enabledNames: string[] }>('scopes.resolve', { mode: 'chat' });
      expect(rStale.enabledNames).not.toContain('deleted_tool');

      // Live change applies immediately inside ToolRegistry without restart!
      s.registry.register(makeFakeTool({ name: 'Read', source: 'builtin', risk: 'read' }));
      const ctx: ToolContext = {
        mode: 'chat',
        projectId: 'proj-1',
        env: s.env,
        readTracker: new ReadTracker(),
        todos: [],
        tainted: false,
      };
      const firstRead = await s.registry.invoke('Read', {}, ctx);
      expect(firstRead.ok, firstRead.content).toBe(true);
      await s.rpc('scopes.setRule', {
        level: 'mode',
        scopeId: 'chat',
        targetKind: 'tool',
        targetId: 'Read',
        setting: 'off',
      });
      const blocked = await s.registry.invoke('Read', {}, ctx);
      expect(blocked.ok).toBe(false);
      expect(blocked.content).toMatch(/not allowed in this scope/i);
    } finally {
      await s.cleanup();
    }
  });
});
