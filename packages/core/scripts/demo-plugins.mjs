/**
 * WP-14 interactive demo:
 * Installs the original `sample-plugin` fixture from a granted folder, turns it ON
 * for ONE project (`demo-proj`), demonstrates lazy skill metadata in M6, read-only
 * `Skill` tool, `/hello` expansion with `$ARGUMENTS`, bundled MCP servers waiting
 * unapproved in M9, and clean disable + remove.
 *
 * Run:
 *   pnpm build
 *   node packages/core/scripts/demo-plugins.mjs
 */
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { newId } from '@athanga/shared';
import {
  CoreHost,
  DirectEnvironment,
  ReadTracker,
  createMemoryTransportPair,
} from '../dist/index.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const samplePluginDir = resolve(__dirname, '../test/fixtures/plugins/sample-plugin');

const root = mkdtempSync(join(tmpdir(), 'athanga-demo-plugins-'));
const dataDir = join(root, 'data');
const logsDir = join(root, 'logs');
const projectDir = join(root, 'project');
mkdirSync(dataDir, { recursive: true });
mkdirSync(logsDir, { recursive: true });
mkdirSync(projectDir, { recursive: true });

let sendControl = (_msg) => undefined;
const host = new CoreHost({
  controlPort: {
    send: () => undefined,
    onMessage: (cb) => {
      sendControl = cb;
    },
  },
});

const [server, client] = createMemoryTransportPair();
host.attachTransport(server);
sendControl({ kind: 'paths', dataDir, logsDir });
await new Promise((r) => setTimeout(r, 60));

const rpc = (method, params = {}) =>
  new Promise((res, rej) => {
    const id = newId();
    const off = client.onMessage((raw) => {
      if (raw.kind === 'response' && raw.id === id) {
        off();
        if (raw.ok) res(raw.result);
        else rej(new Error(`${raw.error.code}: ${raw.error.message}`));
      }
    });
    client.send({ kind: 'request', id, method, params });
  });

try {
  // Seed one trusted project in SQLite.
  host.database.db
    .prepare(
      'INSERT INTO projects (id, name, path, trust, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
    )
    .run(
      'demo-proj',
      'Demo Project',
      projectDir,
      'trusted',
      new Date().toISOString(),
      new Date().toISOString(),
    );

  // 1. Grant sample-plugin folder (simulating Main's native folder picker, F-02).
  sendControl({ kind: 'folderGrant', path: samplePluginDir });

  // 2. Stage, hash & preview.
  const preview = await rpc('plugins.inspect', {
    source: { kind: 'grant', path: samplePluginDir },
  });
  console.log('\n1) PREVIEW:', {
    name: preview.name,
    version: preview.version,
    skills: preview.skills.map((s) => s.name),
    commands: preview.commands.map((c) => c.name),
    mcpServers: preview.mcpServers.map((m) => `${m.name} (${m.sourceFile})`),
    unsupported: preview.unsupportedParts.map((u) => u.kind),
  });

  // 3. Approve & install (starts OFF everywhere).
  const { plugin } = await rpc('plugins.install', {
    stagingId: preview.stagingId,
    expectedHash: preview.contentHash,
  });
  console.log('\n2) INSTALLED (default OFF):', {
    id: plugin.id,
    installPath: plugin.installPath,
    enabledGlobally: plugin.enabledGlobally,
  });

  // 4. Turn ON for ONE project (`demo-proj`).
  await rpc('plugins.setEnabled', { id: plugin.id, enabled: true, projectId: 'demo-proj' });
  const cmds = await rpc('plugins.commands', { projectId: 'demo-proj' });
  console.log(
    '\n3) ENABLED FOR demo-proj — commands:',
    cmds.commands.map((c) => c.trigger),
  );

  // 5. Expand slash command.
  const expanded = await rpc('plugins.expandCommand', {
    trigger: '/hello',
    argsText: 'Athanga User',
    projectId: 'demo-proj',
  });
  console.log('\n4) EXPANDED /hello:', expanded.text);

  // 6. Read full skill body via read-only Skill tool.
  const env = new DirectEnvironment(projectDir, host.getEnvManager().git);
  const skillRes = await host.getToolRegistry().invoke(
    'Skill',
    { name: 'sample-plugin:greeter' },
    {
      mode: 'chat',
      projectId: 'demo-proj',
      env,
      readTracker: new ReadTracker(),
      todos: [],
      tainted: false,
    },
  );
  console.log('\n5) SKILL TOOL:', skillRes.content);

  // 7. Show bundled MCP servers waiting unapproved in M9.
  const mcp = await rpc('mcp.list');
  console.log(
    '\n6) BUNDLED MCP SERVERS:',
    mcp.servers.map((s) => ({ name: s.name, approved: s.approved, label: s.approvalLabel })),
  );

  // 8. Disable & remove completely.
  await rpc('plugins.remove', { id: plugin.id });
  const mcpAfter = await rpc('mcp.list');
  console.log('\n7) AFTER REMOVE — bundled MCP count:', mcpAfter.servers.length);
  await env.dispose();
} finally {
  await host.shutdown();
  rmSync(root, { recursive: true, force: true });
}
