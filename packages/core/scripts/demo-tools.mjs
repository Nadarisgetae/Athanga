import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Redactor } from '@athanga/shared';
import {
  AuditLogRepo,
  DirectEnvironment,
  GitService,
  PermissionGuard,
  PermissionRulesRepo,
  ReadTracker,
  SettingsRepo,
  ToolRegistry,
  buildM12SecretPatterns,
  createBuiltinTools,
  openDatabase,
  resolveBashShell,
  runMigrations,
} from '../dist/index.js';

const projectDir = mkdtempSync(join(tmpdir(), 'athanga tools demo-'));
const dbDir = mkdtempSync(join(tmpdir(), 'athanga tools db-'));
const opened = openDatabase(dbDir);
const git = new GitService();
const env = new DirectEnvironment(projectDir, git);

try {
  runMigrations(opened.db, opened.backupsDir);
  const redactor = new Redactor(buildM12SecretPatterns());
  const guard = new PermissionGuard({
    rules: new PermissionRulesRepo(opened.db),
    audit: new AuditLogRepo(opened.db),
    settings: new SettingsRepo(opened.db),
    redactor,
  });

  const registry = new ToolRegistry({
    guard,
    redactor,
    approvalHook: {
      requestApproval: async (info) => {
        console.log(`[Demo auto-approve] ${info.toolName} (${info.riskTier}): ${info.target}`);
        return 'allow_once';
      },
    },
  });
  for (const tool of createBuiltinTools({ git })) {
    registry.register(tool);
  }

  const ctx = {
    projectId: null,
    env,
    readTracker: new ReadTracker(),
    todos: [],
    tainted: false,
  };

  console.log('=== WP-11 M8 Tool Registry Demo (no AI) ===');
  console.log('Bash shell:', resolveBashShell().kind, resolveBashShell().binary);
  console.log(
    'Registered tools:',
    registry
      .list()
      .map((t) => t.name)
      .join(', '),
  );

  console.log(
    '\n1) Write:',
    await registry.invoke('Write', { file_path: 'demo.txt', content: 'hello world\n' }, ctx),
  );
  console.log('2) Read :', await registry.invoke('Read', { file_path: 'demo.txt' }, ctx));
  console.log(
    '3) Edit :',
    await registry.invoke(
      'Edit',
      { file_path: 'demo.txt', old_string: 'world', new_string: 'Athanga' },
      ctx,
    ),
  );
  console.log('4) Glob :', await registry.invoke('Glob', { pattern: '*.txt' }, ctx));
  console.log('5) Grep :', await registry.invoke('Grep', { pattern: 'Athanga' }, ctx));
  console.log('6) Bash :', await registry.invoke('Bash', { command: 'echo from-shell' }, ctx));
  await git.init(projectDir);
  console.log('7) Git  :', (await registry.invoke('Git', { action: 'status' }, ctx)).ok);
  console.log(
    '8) SSRF :',
    await registry.invoke('WebFetch', { url: 'http://127.0.0.1:8080/secret' }, ctx),
  );
  console.log('9) Escape:', await registry.invoke('Read', { file_path: '../secret.txt' }, ctx));
  console.log('Context tainted after untrusted read/fetch:', ctx.tainted);
} finally {
  await env.dispose();
  opened.close();
  rmSync(projectDir, { recursive: true, force: true });
  rmSync(dbDir, { recursive: true, force: true });
}
