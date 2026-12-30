/**
 * WP-17 interactive CLI demo:
 * Creates a small sample project with a failing `add.js`, runs a scripted fake-provider agent
 * inside an isolated worktree, prints every `run:<id>` event, snapshot checkpoint ID,
 * and the labeled closing claim.
 *
 * Run:
 *   pnpm build
 *   node packages/core/scripts/demo-agent-runtime.mjs
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Redactor } from '@athanga/shared';
import {
  AgentRuntime,
  CheckpointsRepo,
  ContextEngine,
  EnvManager,
  EventBus,
  GitService,
  PermissionGuard,
  PermissionRulesRepo,
  ApprovalsRepo,
  AuditLogRepo,
  ProjectsLookupRepo,
  ProjectConfigLoader,
  RunEventsRepo,
  RunsRepo,
  ScopeResolver,
  ScopeRulesRepo,
  SettingsRepo,
  SnapshotService,
  SnapshotsRepo,
  ToolRegistry,
  WorktreeManager,
  WorktreesRepo,
  buildM12SecretPatterns,
  createBuiltinTools,
  openDatabase,
  runMigrations,
} from '../dist/index.js';

const root = mkdtempSync(join(tmpdir(), 'athanga-demo-wp17-'));
const dataDir = join(root, 'data');
const projDir = join(root, 'project');
mkdirSync(dataDir, { recursive: true });
mkdirSync(projDir, { recursive: true });

const opened = openDatabase(dataDir);
runMigrations(opened.db, opened.backupsDir);
const now = new Date().toISOString();
opened.db
  .prepare(
    'INSERT INTO projects (id, name, path, trust, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
  )
  .run('demo-p', 'Demo Project', projDir, 'trusted', now, now);

const git = new GitService();
await git.init(projDir);
await git.runWithEnv(projDir, ['config', 'user.name', 'Demo'], {});
await git.runWithEnv(projDir, ['config', 'user.email', 'demo@athanga.local'], {});
writeFileSync(join(projDir, 'add.js'), 'export const add = (a, b) => a - b;\n');
await git.add(projDir, ['add.js']);
await git.commit(projDir, 'initial buggy commit');

const turns = [
  [{ type: 'toolCall', id: 'c1', name: 'Read', input: { file_path: 'add.js' } }, { type: 'done' }],
  [
    {
      type: 'toolCall',
      id: 'c2',
      name: 'Write',
      input: { file_path: 'add.js', content: 'export const add = (a, b) => a + b;\n' },
    },
    { type: 'done' },
  ],
  [{ type: 'text', delta: 'Replaced minus with plus in add.js.' }, { type: 'done' }],
];
let step = 0;
const fakeGateway = {
  async *chat(opts) {
    await opts.build({ model: 'fake/coder', contextTokens: 16_000 });
    for (const ev of turns[Math.min(step++, turns.length - 1)]) {
      yield ev;
    }
  },
};

const redactor = new Redactor(buildM12SecretPatterns());
const bus = new EventBus();
const projects = new ProjectsLookupRepo(opened.db);
const approvals = new ApprovalsRepo(opened.db);
const guard = new PermissionGuard({
  rules: new PermissionRulesRepo(opened.db),
  audit: new AuditLogRepo(opened.db),
  settings: new SettingsRepo(opened.db),
  redactor,
  isProjectTrusted: () => true,
});
const worktrees = new WorktreeManager(dataDir, git, new WorktreesRepo(opened.db));
const snapshots = new SnapshotService(dataDir, git, new SnapshotsRepo(opened.db));
const envManager = new EnvManager({
  git,
  projects,
  worktrees,
  snapshots,
  isFolderGranted: () => true,
});
const registry = new ToolRegistry({
  guard,
  redactor,
  approvalHook: { requestApproval: async () => 'allow_once' },
});
for (const t of createBuiltinTools({ git })) registry.register(t);
const scopeResolver = new ScopeResolver({
  rules: new ScopeRulesRepo(opened.db),
  projects,
  configLoader: new ProjectConfigLoader(envManager.watcher),
});
const runs = new RunsRepo(opened.db);
const runEvents = new RunEventsRepo(opened.db, redactor);
const checkpoints = new CheckpointsRepo(opened.db);
const runtime = new AgentRuntime({
  runs,
  runEvents,
  checkpoints,
  projects,
  approvals,
  gateway: fakeGateway,
  contextEngine: new ContextEngine(),
  toolRegistry: registry,
  scopeResolver,
  guard,
  envManager,
  redactor,
  bus,
});

try {
  const run = await runtime.start({
    agent: { name: 'demo-fixer', instructions: 'Fix add.js.', task: 'code', maxSteps: 30 },
    task: 'Fix the bug in add.js.',
    projectId: 'demo-p',
  });
  while (!['done', 'failed', 'cancelled', 'paused'].includes(runs.getById(run.id).state)) {
    await new Promise((r) => setTimeout(r, 30));
  }
  const finalRun = runs.getById(run.id);
  console.log(
    '\nRun finished:',
    finalRun.state,
    'env:',
    finalRun.envKind,
    'steps:',
    finalRun.stepsUsed,
  );
  console.log(
    'Main repo untouched:',
    JSON.stringify(readFileSync(join(projDir, 'add.js'), 'utf8')),
  );
  console.log(
    'Worktree fixed file:',
    JSON.stringify(readFileSync(join(finalRun.envRoot, 'add.js'), 'utf8')),
  );
  console.log(
    'Checkpoints:',
    checkpoints.listByRun(run.id).map((c) => ({ step: c.stepIndex, snapshotId: c.snapshotId })),
  );
  console.log('Events:');
  for (const ev of runEvents.replayAfter(run.id, 0)) {
    console.log(`  [${ev.seq}] ${ev.type}`, ev.payload.name ?? ev.payload.state ?? '');
  }
  console.log('\nClosing claim:', finalRun.closingClaim);
} finally {
  runtime.cancelAll();
  await envManager.disposeAll();
  opened.close();
  rmSync(root, { recursive: true, force: true });
}
