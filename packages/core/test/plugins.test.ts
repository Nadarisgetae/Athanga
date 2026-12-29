import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import childProcess from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { newId, type ProtocolMessage, type ResponseMessage } from '@athanga/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ControlPort } from '../src/control.js';
import { CoreHost } from '../src/host.js';
import {
  copyPluginToStaging,
  expandCommandArguments,
  parseMarkdownFrontmatter,
  toFsLongPath,
  validateSafeSegmentName,
} from '../src/plugins/index.js';
import { MAX_PLUGIN_FILES, MAX_PLUGIN_FRONTMATTER_BYTES } from '../src/plugins/types.js';
import { DirectEnvironment } from '../src/env/direct.js';
import { ReadTracker } from '../src/tools/types.js';
import { createMemoryTransportPair } from '../src/transport.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const FIXTURES_DIR = resolve(__dirname, 'fixtures', 'plugins');

const tempDirs: string[] = [];

function makeTempDir(prefix = 'athanga-plugin-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.restoreAllMocks();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(toFsLongPath(dir), { recursive: true, force: true });
    }
  }
});

interface Harness {
  host: CoreHost;
  dataDir: string;
  logsDir: string;
  client: ReturnType<typeof createMemoryTransportPair>[1];
  grantFolder: (path: string) => void;
  rpc: <T = unknown>(method: string, params?: Record<string, unknown>) => Promise<T>;
  rpcRaw: (method: string, params?: Record<string, unknown>) => Promise<ResponseMessage>;
  insertProject: (id: string, name: string, path: string, trust?: 'trusted' | 'untrusted') => void;
  close: () => Promise<void>;
}

async function createHarness(): Promise<Harness> {
  const root = makeTempDir('athanga-plugin-core-');
  const dataDir = join(root, 'data');
  const logsDir = join(root, 'logs');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(logsDir, { recursive: true });

  let controlCb: ((raw: unknown) => void) | null = null;
  const controlPort: ControlPort = {
    send: () => undefined,
    onMessage: (cb) => {
      controlCb = cb;
    },
  };

  const host = new CoreHost({ controlPort });
  const [server, client] = createMemoryTransportPair();
  host.attachTransport(server);

  const sendControl = (msg: unknown) => controlCb?.(msg);
  sendControl({ kind: 'paths', dataDir, logsDir });
  await new Promise((r) => setTimeout(r, 40));

  const rpcRaw = async (
    method: string,
    params: Record<string, unknown> = {},
  ): Promise<ResponseMessage> => {
    const id = newId();
    return new Promise<ResponseMessage>((resolvePromise, reject) => {
      const timer = setTimeout(() => reject(new Error(`RPC timeout: ${method}`)), 5_000);
      const off = client.onMessage((raw) => {
        const m = raw as ProtocolMessage;
        if (m.kind === 'response' && m.id === id) {
          clearTimeout(timer);
          off();
          resolvePromise(m);
        }
      });
      client.send({ kind: 'request', id, method, params });
    });
  };

  const rpc = async <T = unknown>(
    method: string,
    params: Record<string, unknown> = {},
  ): Promise<T> => {
    const res = await rpcRaw(method, params);
    if (!res.ok) {
      throw new Error(`${res.error.code}: ${res.error.message}`);
    }
    return res.result as T;
  };

  const insertProject = (
    id: string,
    name: string,
    path: string,
    trust: 'trusted' | 'untrusted' = 'trusted',
  ) => {
    // Direct insert through CoreHost's persistence database for test isolation.
    const db = (
      host as unknown as {
        database: { db: { prepare: (s: string) => { run: (...a: unknown[]) => void } } };
      }
    ).database.db;
    db.prepare(
      'INSERT INTO projects (id, name, path, trust, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
    ).run(id, name, path, trust, new Date().toISOString(), new Date().toISOString());
  };

  return {
    host,
    dataDir,
    logsDir,
    client,
    grantFolder: (p: string) => sendControl({ kind: 'folderGrant', path: p }),
    rpc,
    rpcRaw,
    insertProject,
    close: async () => {
      await host.shutdown();
    },
  };
}

describe('WP-14 · M10-A Plugin host (local folders)', () => {
  it('installs sample plugin with zero child processes, gates by project scope, runs Skill & command, flags unsupported parts, ignores allowed-tools, and removes cleanly', async () => {
    const h = await createHarness();
    try {
      const workRoot = makeTempDir('athanga-proj-');
      const sourceCopy = join(makeTempDir('athanga-src-'), 'sample-plugin');
      cpSync(join(FIXTURES_DIR, 'sample-plugin'), sourceCopy, { recursive: true });
      h.insertProject('proj-1', 'Demo Project', workRoot, 'trusted');

      // Ungranted raw path must be rejected (F-02 / Condition #2).
      const denied = await h.rpcRaw('plugins.inspect', {
        source: { kind: 'grant', path: sourceCopy },
      });
      expect(denied.ok).toBe(false);
      if (!denied.ok) {
        expect(denied.error.code).toBe('PERMISSION_DENIED');
      }

      // Grant folder and spy on child_process to prove zero processes spawn during inspect/install.
      h.grantFolder(sourceCopy);
      const spawnSpy = vi.spyOn(childProcess, 'spawn');
      const execSpy = vi.spyOn(childProcess, 'exec');
      const execFileSpy = vi.spyOn(childProcess, 'execFile');
      const forkSpy = vi.spyOn(childProcess, 'fork');
      const spawnSyncSpy = vi.spyOn(childProcess, 'spawnSync');
      const execSyncSpy = vi.spyOn(childProcess, 'execSync');

      const preview = await h.rpc<{
        stagingId: string;
        contentHash: string;
        name: string;
        version: string;
        skills: Array<{ name: string; ignoredAllowedTools: string[] }>;
        commands: Array<{ name: string }>;
        mcpServers: Array<{ name: string; args?: string[]; sourceFile: string }>;
        agentFiles: string[];
        unsupportedParts: Array<{ kind: string }>;
        warnings: string[];
      }>('plugins.inspect', {
        source: { kind: 'grant', path: sourceCopy },
      });

      expect(preview.name).toBe('sample-plugin');
      expect(preview.version).toBe('1.0.0');
      expect(preview.skills[0]?.name).toBe('greeter');
      // allowed-tools is recorded as ignored only (Condition #5 / #12).
      expect(preview.skills[0]?.ignoredAllowedTools).toEqual(['Bash', 'Write']);
      expect(preview.commands.map((c) => c.name)).toEqual(['hello']);
      // Both .mcp.json AND inline plugin.json.mcpServers supported (Condition #10).
      expect(preview.mcpServers.map((s) => s.sourceFile).sort()).toEqual([
        '.mcp.json',
        'plugin.json',
      ]);
      // ${CLAUDE_PLUGIN_ROOT} is expanded to final install path (Condition #10).
      for (const s of preview.mcpServers) {
        expect(s.args?.[0]).toContain(join('plugins', 'sample-plugin', '1.0.0'));
        expect(s.args?.[0]).not.toContain('${CLAUDE_PLUGIN_ROOT}');
      }
      // Agent files stored for WP-18; hooks & agents flagged unsupported (Condition #9).
      expect(preview.agentFiles).toEqual(['agents/reviewer.md']);
      expect(preview.unsupportedParts.map((u) => u.kind)).toEqual(
        expect.arrayContaining(['agents', 'hooks']),
      );

      // Install after approval.
      const installedRes = await h.rpc<{
        plugin: {
          id: string;
          installPath: string;
          effectiveEnabled: boolean;
          mcpServerIds: string[];
        };
      }>('plugins.install', {
        stagingId: preview.stagingId,
        expectedHash: preview.contentHash,
      });

      expect(spawnSpy).not.toHaveBeenCalled();
      expect(execSpy).not.toHaveBeenCalled();
      expect(execFileSpy).not.toHaveBeenCalled();
      expect(forkSpy).not.toHaveBeenCalled();
      expect(spawnSyncSpy).not.toHaveBeenCalled();
      expect(execSyncSpy).not.toHaveBeenCalled();

      const plugin = installedRes.plugin;
      // Starts OFF everywhere until scoped (Condition #8).
      expect(plugin.effectiveEnabled).toBe(false);
      expect(plugin.mcpServerIds).toHaveLength(2);

      // Bundled MCP servers are registered in M9 as unapproved (never auto-started).
      const mcpList = await h.rpc<{ servers: Array<{ source: string; approved: boolean }> }>(
        'mcp.list',
      );
      const bundled = mcpList.servers.filter((s) => s.source === `plugin:${plugin.id}`);
      expect(bundled).toHaveLength(2);
      expect(bundled.every((b) => !b.approved)).toBe(true);

      // Delete original source folder — runtime MUST read only from installed copy (Condition #11)!
      rmSync(sourceCopy, { recursive: true, force: true });

      // While OFF: commands empty, Skill tool denied, M6 skill catalog empty.
      const cmdsOff = await h.rpc<{ commands: unknown[] }>('plugins.commands', {
        projectId: 'proj-1',
      });
      expect(cmdsOff.commands).toHaveLength(0);

      const registry = h.host.getToolRegistry()!;
      const env = new DirectEnvironment(workRoot, h.host.getEnvManager()!.git);
      const skillOffRes = await registry.invoke(
        'Skill',
        { name: 'sample-plugin:greeter' },
        {
          mode: 'chat',
          projectId: 'proj-1',
          env,
          readTracker: new ReadTracker(),
          todos: [],
          tainted: false,
        },
      );
      expect(skillOffRes.ok).toBe(false);
      expect(skillOffRes.content).toMatch(/disabled/i);

      // Turn plugin ON for proj-1 only (Condition #8 / #13).
      await h.rpc('plugins.setEnabled', { id: plugin.id, enabled: true, projectId: 'proj-1' });

      // Active in proj-1, still OFF globally!
      const cmdsOn = await h.rpc<{ commands: Array<{ trigger: string }> }>('plugins.commands', {
        projectId: 'proj-1',
      });
      expect(cmdsOn.commands.map((c) => c.trigger)).toEqual(['/hello']);
      const cmdsGlobal = await h.rpc<{ commands: unknown[] }>('plugins.commands', {});
      expect(cmdsGlobal.commands).toHaveLength(0);

      // M6 context includes metadata ONLY (not full skill body!).
      const ctxEngine = h.host.getContextEngine()!;
      const built = await ctxEngine.build(
        {
          kind: 'thread',
          id: 't1',
          getProjectContext: () => ({ projectId: 'proj-1', path: workRoot, trust: 'trusted' }),
          listMessages: () => [
            { id: 'm1', role: 'user', parts: [{ type: 'text', text: 'hi' }], createdAt: '' },
          ],
          loadSummary: () => null,
          saveSummary: () => {
            throw new Error('unused');
          },
          deleteSummary: () => undefined,
        },
        { contextSize: 8000, replyReserve: 500, systemPrompt: 'Base.' },
      );
      expect(built.system).toContain('sample-plugin:greeter');
      expect(built.system).not.toContain('Greet the user warmly in one short sentence');

      // Read-only Skill tool returns full body from installed copy (source is already deleted!).
      const skillOnRes = await registry.invoke(
        'Skill',
        { name: 'sample-plugin:greeter' },
        {
          mode: 'chat',
          projectId: 'proj-1',
          env,
          readTracker: new ReadTracker(),
          todos: [],
          tainted: false,
        },
      );
      expect(skillOnRes.ok).toBe(true);
      expect(skillOnRes.content).toContain('Greet the user warmly');
      expect(skillOnRes.content).toContain('ignores');

      // Slash command expands $ARGUMENTS cleanly as plain text.
      const expanded = await h.rpc<{ text: string }>('plugins.expandCommand', {
        trigger: '/hello',
        argsText: 'Athanga Team',
        projectId: 'proj-1',
      });
      expect(expanded.text).toContain('Say hello to Athanga Team!');
      expect(expanded.text).toContain(plugin.installPath);

      // Turning plugin OFF removes skills, commands, and blocks Skill tool.
      await h.rpc('plugins.setEnabled', { id: plugin.id, enabled: false, projectId: 'proj-1' });
      const cmdsDisabled = await h.rpc<{ commands: unknown[] }>('plugins.commands', {
        projectId: 'proj-1',
      });
      expect(cmdsDisabled.commands).toHaveLength(0);

      // Removing plugin deletes DB row, installed folder, and bundled MCP servers together.
      await h.rpc('plugins.remove', { id: plugin.id });
      expect(existsSync(plugin.installPath)).toBe(false);
      const mcpAfter = await h.rpc<{ servers: Array<{ source: string }> }>('mcp.list');
      expect(mcpAfter.servers.filter((s) => s.source === `plugin:${plugin.id}`)).toHaveLength(0);
      await env.dispose();
    } finally {
      await h.close();
    }
  });

  it('rejects broken manifests, tampered staging copies, shell syntax execution, and handles clashes & missing version', async () => {
    const h = await createHarness();
    try {
      // 1. Broken manifest returns a clear error without stopping Core.
      const brokenDir = join(FIXTURES_DIR, 'broken-plugin');
      h.grantFolder(brokenDir);
      const brokenRes = await h.rpcRaw('plugins.inspect', {
        source: { kind: 'grant', path: brokenDir },
      });
      expect(brokenRes.ok).toBe(false);
      // Core still answers ping normally.
      const ping = await h.rpc<{ text: string }>('system.ping', { text: 'alive' });
      expect(ping.text).toBe('alive');

      // 2. Tampered staging copy between inspect and install is rejected.
      const shellDir = join(FIXTURES_DIR, 'shell-syntax-plugin');
      h.grantFolder(shellDir);
      const shellPreview = await h.rpc<{
        stagingId: string;
        contentHash: string;
        commands: Array<{ hasShellSyntax: boolean }>;
      }>('plugins.inspect', {
        source: { kind: 'grant', path: shellDir },
      });
      expect(shellPreview.commands[0]?.hasShellSyntax).toBe(true);

      const stagingFile = join(
        h.dataDir,
        'plugins',
        '.staging',
        shellPreview.stagingId,
        'commands',
        'danger.md',
      );
      writeFileSync(stagingFile, readFileSync(stagingFile, 'utf8') + '\nTAMPERED', 'utf8');
      const tamperRes = await h.rpcRaw('plugins.install', {
        stagingId: shellPreview.stagingId,
        expectedHash: shellPreview.contentHash,
      });
      expect(tamperRes.ok).toBe(false);
      expect(existsSync(join(h.dataDir, 'plugins', '.staging', shellPreview.stagingId))).toBe(
        false,
      );

      // 3. Re-inspect & install shell-syntax-plugin cleanly: shell syntax MUST NEVER execute!
      const freshShell = await h.rpc<{ stagingId: string; contentHash: string }>(
        'plugins.inspect',
        { source: { kind: 'grant', path: shellDir } },
      );
      const shellInst = await h.rpc<{ plugin: { id: string } }>('plugins.install', {
        stagingId: freshShell.stagingId,
        expectedHash: freshShell.contentHash,
      });
      await h.rpc('plugins.setEnabled', { id: shellInst.plugin.id, enabled: true });

      const expanded = await h.rpc<{
        text: string;
        hasShellSyntax: boolean;
        warnings: string[];
      }>('plugins.expandCommand', {
        trigger: '/shell-syntax-plugin:danger',
        argsText: 'safe-arg',
      });
      expect(expanded.hasShellSyntax).toBe(true);
      expect(expanded.warnings.length).toBeGreaterThan(0);
      expect(expanded.text).toContain('Review target: safe-arg');
      expect(expanded.text).toContain('!`node -e');
      expect(existsSync(join(process.cwd(), 'SHOULD_NOT_EXIST.txt'))).toBe(false);
      expect(existsSync(join(process.cwd(), 'SHOULD_NOT_EXIST_2.txt'))).toBe(false);

      // 4. Built-in clash wins short name; /plugin-name:command still works; missing version uses content hash.
      const noVerDir = makeTempDir('athanga-nover-');
      mkdirSync(join(noVerDir, '.claude-plugin'), { recursive: true });
      mkdirSync(join(noVerDir, 'commands'), { recursive: true });
      writeFileSync(
        join(noVerDir, '.claude-plugin', 'plugin.json'),
        JSON.stringify({ name: 'clash-a' }),
      );
      writeFileSync(join(noVerDir, 'commands', 'help.md'), 'Custom help for $ARGUMENTS');
      h.grantFolder(noVerDir);
      const noVerPreview = await h.rpc<{
        stagingId: string;
        contentHash: string;
        version: string;
        versionSource: string;
      }>('plugins.inspect', { source: { kind: 'grant', path: noVerDir } });
      expect(noVerPreview.versionSource).toBe('content_hash');
      expect(noVerPreview.version).toBe(`hash-${noVerPreview.contentHash.slice(0, 12)}`);

      const noVerInst = await h.rpc<{ plugin: { id: string } }>('plugins.install', {
        stagingId: noVerPreview.stagingId,
        expectedHash: noVerPreview.contentHash,
      });
      await h.rpc('plugins.setEnabled', { id: noVerInst.plugin.id, enabled: true });

      const clashCmds = await h.rpc<{
        commands: Array<{ trigger: string; shadowedByBuiltin: boolean }>;
      }>('plugins.commands', {});
      const helpCmd = clashCmds.commands.find((c) => c.trigger === '/clash-a:help');
      expect(helpCmd?.shadowedByBuiltin).toBe(true);

      const builtinBlock = await h.rpcRaw('plugins.expandCommand', { trigger: '/help' });
      expect(builtinBlock.ok).toBe(false);

      const namespacedOk = await h.rpc<{ text: string }>('plugins.expandCommand', {
        trigger: '/clash-a:help',
        argsText: 'topic',
      });
      expect(namespacedOk.text).toBe('Custom help for topic');

      // Plain-text argument helper unit check.
      expect(expandCommandArguments('$1 -> $2 ($ARGUMENTS)', 'alpha beta')).toBe(
        'alpha -> beta (alpha beta)',
      );
    } finally {
      await h.close();
    }
  });

  it('enforces staging limits, skips .git/node_modules, rejects escaping symlinks, oversized YAML, and Windows unsafe names', () => {
    // 1. Escaping symlink / junction rejected.
    const outsideDir = makeTempDir('athanga-outside-');
    writeFileSync(join(outsideDir, 'secret.txt'), 'secret');
    const symPlugin = makeTempDir('athanga-sym-');
    const symTarget = join(symPlugin, 'escape-link');
    symlinkSync(outsideDir, symTarget, process.platform === 'win32' ? 'junction' : 'dir');
    const stageSym = join(makeTempDir('athanga-stage-'), 'out');
    expect(() => copyPluginToStaging(symPlugin, stageSym)).toThrow(/symlink|escapes/i);

    // 2. .git and node_modules skipped cleanly.
    const cleanSrc = makeTempDir('athanga-skip-');
    mkdirSync(join(cleanSrc, '.git'), { recursive: true });
    mkdirSync(join(cleanSrc, 'node_modules', 'pkg'), { recursive: true });
    writeFileSync(join(cleanSrc, '.git', 'HEAD'), 'ref: refs/heads/main');
    writeFileSync(join(cleanSrc, 'node_modules', 'pkg', 'index.js'), 'module.exports = {}');
    writeFileSync(join(cleanSrc, 'README.md'), 'hello');
    const stageSkip = join(makeTempDir('athanga-stage-skip-'), 'out');
    const skipRes = copyPluginToStaging(cleanSrc, stageSkip);
    expect(skipRes.skippedCounts).toEqual({ git: 1, nodeModules: 1 });
    expect(skipRes.fileCount).toBe(1);

    // 3. Too many files rejected.
    const manySrc = makeTempDir('athanga-many-');
    for (let i = 0; i <= MAX_PLUGIN_FILES; i += 1) {
      writeFileSync(join(manySrc, `f${i}.txt`), 'x');
    }
    expect(() =>
      copyPluginToStaging(manySrc, join(makeTempDir('athanga-stage-many-'), 'out')),
    ).toThrow(/maximum file count/i);

    // 4. Oversized YAML frontmatter rejected.
    const bigYaml = `---\ndesc: ${'a'.repeat(MAX_PLUGIN_FRONTMATTER_BYTES + 100)}\n---\nBody`;
    expect(() => parseMarkdownFrontmatter(bigYaml, 'skills/big/SKILL.md')).toThrow(/exceeds/i);

    // 5. Windows reserved names, trailing dots/spaces, spaces in path, and long path helper.
    expect(() => validateSafeSegmentName('CON')).toThrow(/reserved Windows/i);
    expect(() => validateSafeSegmentName('NUL')).toThrow(/reserved Windows/i);
    expect(() => validateSafeSegmentName('COM1.txt')).toThrow(/reserved Windows/i);
    expect(() => validateSafeSegmentName('bad.')).toThrow(/dot or space/i);
    expect(() => validateSafeSegmentName('bad ')).toThrow(/dot or space/i);

    const spacedDir = join(makeTempDir('athanga with spaces '), 'nested plugin');
    mkdirSync(spacedDir, { recursive: true });
    writeFileSync(join(spacedDir, 'README.md'), 'spaces ok');
    const spacedStage = join(makeTempDir('athanga stage spaces '), 'out');
    expect(copyPluginToStaging(spacedDir, spacedStage).fileCount).toBe(1);

    if (process.platform === 'win32') {
      const longCandidate = join('C:\\', 'a'.repeat(120), 'b'.repeat(130), 'file.txt');
      expect(toFsLongPath(longCandidate).startsWith('\\\\?\\')).toBe(true);
    }
  });
});
