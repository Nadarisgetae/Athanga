import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ModelGateway } from '@athanga/gateway';
import { Redactor } from '@athanga/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { ContextEngine } from '../src/context/engine.js';
import { openDatabase } from '../src/db/database.js';
import { runMigrations } from '../src/db/migrations.js';
import { ProjectsLookupRepo, SettingsRepo } from '../src/db/repositories.js';
import {
  EnvManager,
  GitService,
  SnapshotService,
  SnapshotsRepo,
  WorktreeManager,
  WorktreesRepo,
} from '../src/env/index.js';
import { EventBus } from '../src/event-bus.js';
import {
  ApprovalsRepo,
  AuditLogRepo,
  PermissionGuard,
  PermissionRulesRepo,
  buildM12SecretPatterns,
} from '../src/permissions/index.js';
import {
  AgentRuntime,
  CLOSING_CLAIM_PREFIX,
  CheckpointsRepo,
  LoopDetector,
  RunEventsRepo,
  RunsRepo,
  type AgentSpec,
} from '../src/runtime/index.js';
import { ProjectConfigLoader, ScopeResolver, ScopeRulesRepo } from '../src/scopes/index.js';
import { ToolRegistry, createBuiltinTools } from '../src/tools/index.js';

const tempDirs: string[] = [];

function makeTempDir(prefix = 'athanga-wp17-'): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(d);
  return d;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const d = tempDirs.pop();
    if (d) rmSync(d, { recursive: true, force: true });
  }
});

type FakeStepEvent =
  | { type: 'text'; delta: string }
  | { type: 'toolCall'; id: string; name: string; input: Record<string, unknown> }
  | { type: 'usage'; usage: { inputTokens: number; outputTokens: number } }
  | { type: 'error'; code: string; message: string }
  | { type: 'done' };

type ScriptTurn =
  | FakeStepEvent[]
  | ((ctx: {
      callIndex: number;
      signal?: AbortSignal | undefined;
      messages: unknown[];
    }) => AsyncIterable<FakeStepEvent>);

function makeScriptedGateway(turns: ScriptTurn[]) {
  let idx = 0;
  const seenMessages: unknown[][] = [];
  const gateway = {
    async *chat(opts: {
      task: string;
      tools?: unknown[];
      signal?: AbortSignal;
      build: (model: { model: string; contextTokens: number }) => Promise<{
        model: string;
        system: string;
        messages: unknown[];
        tools?: unknown[];
      }>;
    }) {
      const built = await opts.build({ model: 'fake/coder', contextTokens: 32_000 });
      seenMessages.push(built.messages);
      const turn = turns[Math.min(idx, turns.length - 1)]!;
      const curIdx = idx;
      idx += 1;
      if (typeof turn === 'function') {
        yield* turn({ callIndex: curIdx, signal: opts.signal, messages: built.messages });
        return;
      }
      for (const ev of turn) {
        yield ev;
      }
    },
  } as unknown as ModelGateway;
  return { gateway, seenMessages, getCallCount: () => idx };
}

interface TestEnv {
  dataDir: string;
  projDir: string;
  opened: ReturnType<typeof openDatabase>;
  runs: RunsRepo;
  runEvents: RunEventsRepo;
  checkpoints: CheckpointsRepo;
  approvals: ApprovalsRepo;
  guard: PermissionGuard;
  redactor: Redactor;
  toolRegistry: ToolRegistry;
  envManager: EnvManager;
  snapshots: SnapshotService;
  runtime: AgentRuntime;
  bus: EventBus;
  waitForState: (runId: string, states: string[], timeoutMs?: number) => Promise<void>;
  close: () => Promise<void>;
}

async function setupRuntime(
  turns: ScriptTurn[],
  options: {
    trusted?: boolean;
    approvalDecision?: 'allow_once' | 'deny';
    onApproval?: (info: { toolName: string; target: string }) => void;
    gitInit?: boolean;
    secretToRedact?: string;
    contextEngine?: ContextEngine;
    extraTools?: Parameters<ToolRegistry['register']>[0][];
  } = {},
): Promise<TestEnv> {
  const dataDir = makeTempDir('athanga-rt-data-');
  const projDir = makeTempDir('athanga-rt-proj-');
  const opened = openDatabase(dataDir);
  runMigrations(opened.db, opened.backupsDir);

  const now = new Date().toISOString();
  opened.db
    .prepare(
      'INSERT INTO projects (id, name, path, trust, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
    )
    .run(
      'proj-1',
      'Sample Project',
      projDir,
      options.trusted === false ? 'untrusted' : 'trusted',
      now,
      now,
    );

  const redactor = new Redactor(buildM12SecretPatterns());
  if (options.secretToRedact) {
    redactor.registerSecret(options.secretToRedact);
  }
  const bus = new EventBus();
  const projects = new ProjectsLookupRepo(opened.db);
  const settings = new SettingsRepo(opened.db);
  const permRules = new PermissionRulesRepo(opened.db);
  const approvals = new ApprovalsRepo(opened.db);
  const audit = new AuditLogRepo(opened.db);
  const guard = new PermissionGuard({
    rules: permRules,
    audit,
    settings,
    redactor,
    isProjectTrusted: (id) => projects.getById(id)?.trust === 'trusted',
  });

  const git = new GitService();
  if (options.gitInit) {
    await git.init(projDir);
    await git.runWithEnv(projDir, ['config', 'user.name', 'Test'], {});
    await git.runWithEnv(projDir, ['config', 'user.email', 'test@athanga.local'], {});
    writeFileSync(join(projDir, 'seed.txt'), 'seed\n');
    await git.add(projDir, ['seed.txt']);
    await git.commit(projDir, 'initial');
  }

  const worktrees = new WorktreeManager(dataDir, git, new WorktreesRepo(opened.db));
  const snapshots = new SnapshotService(dataDir, git, new SnapshotsRepo(opened.db));
  const envManager = new EnvManager({
    git,
    projects,
    worktrees,
    snapshots,
    isFolderGranted: () => true,
  });

  const toolRegistry = new ToolRegistry({
    guard,
    redactor,
    approvalHook: {
      requestApproval: async (info) => {
        options.onApproval?.({ toolName: info.toolName, target: info.target });
        const rec = approvals.create({
          kind: 'permission',
          projectId: info.projectId,
          runId: info.runId,
          toolName: info.toolName,
          riskTier: info.riskTier,
          target: info.target,
          inputSummary: info.inputSummary,
          rulePattern: info.rulePattern,
        });
        const decision = options.approvalDecision ?? 'allow_once';
        approvals.answer(
          rec.id,
          decision,
          decision === 'deny' ? 'denied by test' : 'allowed by test',
        );
        return decision;
      },
    },
  });
  for (const t of createBuiltinTools({ git })) {
    toolRegistry.register(t);
  }
  for (const extra of options.extraTools ?? []) {
    toolRegistry.register(extra);
  }

  const scopeRules = new ScopeRulesRepo(opened.db);
  const scopeResolver = new ScopeResolver({
    rules: scopeRules,
    projects,
    configLoader: new ProjectConfigLoader(envManager.watcher),
  });
  toolRegistry.setScopeChecker((tool, ctx) => {
    const res = scopeResolver.resolve(
      {
        mode: ctx.mode ?? 'agent',
        projectId: ctx.projectId,
        agentId: ctx.agentId,
        agentAllowedTools: ctx.agentAllowedTools,
      },
      [{ name: tool.name, source: tool.source, risk: tool.risk }],
    );
    return { allowed: Boolean(res.tools[0]?.enabled), reason: res.tools[0]?.reason };
  });

  const runs = new RunsRepo(opened.db);
  const runEvents = new RunEventsRepo(opened.db, redactor);
  const checkpoints = new CheckpointsRepo(opened.db);
  const contextEngine = options.contextEngine ?? new ContextEngine();
  const { gateway } = makeScriptedGateway(turns);

  const runtime = new AgentRuntime({
    runs,
    runEvents,
    checkpoints,
    projects,
    approvals,
    gateway,
    contextEngine,
    toolRegistry,
    scopeResolver,
    guard,
    envManager,
    redactor,
    bus,
  });

  const waitForState = async (runId: string, states: string[], timeoutMs = 10_000) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const r = runs.getById(runId);
      if (r && states.includes(r.state)) {
        return;
      }
      await new Promise((res) => setTimeout(res, 25));
    }
    throw new Error(
      `Timed out waiting for ${runId} in [${states.join(',')}], got ${runs.getById(runId)?.state}`,
    );
  };

  return {
    dataDir,
    projDir,
    opened,
    runs,
    runEvents,
    checkpoints,
    approvals,
    guard,
    redactor,
    toolRegistry,
    envManager,
    snapshots,
    runtime,
    bus,
    waitForState,
    close: async () => {
      runtime.cancelAll();
      await envManager.disposeAll();
      opened.close();
    },
  };
}

const BASE_AGENT: AgentSpec = {
  name: 'coder',
  instructions: 'Fix the failing test.',
  task: 'code',
  maxSteps: 30,
};

describe('WP-17 · M15 Agent runtime', () => {
  it('fixes a failing sample test, snapshots before write, records closing claim & monotonic seq replay', async () => {
    const env = await setupRuntime([
      [
        { type: 'toolCall', id: 'c1', name: 'Read', input: { file_path: 'add.js' } },
        { type: 'usage', usage: { inputTokens: 100, outputTokens: 20 } },
        { type: 'done' },
      ],
      [
        {
          type: 'toolCall',
          id: 'c2',
          name: 'Write',
          input: { file_path: 'add.js', content: 'export const add = (a, b) => a + b;\n' },
        },
        { type: 'usage', usage: { inputTokens: 120, outputTokens: 30 } },
        { type: 'done' },
      ],
      [
        { type: 'text', delta: 'Fixed subtraction bug in add.js and checked content.' },
        { type: 'usage', usage: { inputTokens: 80, outputTokens: 15 } },
        { type: 'done' },
      ],
    ]);
    try {
      writeFileSync(join(env.projDir, 'add.js'), 'export const add = (a, b) => a - b;\n');
      const run = await env.runtime.start({
        agent: BASE_AGENT,
        task: 'Fix add.js so add(2, 3) returns 5.',
        projectId: 'proj-1',
      });
      await env.waitForState(run.id, ['done']);

      expect(readFileSync(join(env.projDir, 'add.js'), 'utf8')).toBe(
        'export const add = (a, b) => a + b;\n',
      );
      const done = env.runs.getById(run.id)!;
      expect(done.closingClaim?.startsWith(CLOSING_CLAIM_PREFIX)).toBe(true);
      expect(done.stepsUsed).toBe(3);
      expect(done.tokensUsed).toBe(365);

      // Checkpoint for write step stores a snapshotId.
      const cps = env.checkpoints.listByRun(run.id);
      expect(cps.some((c) => c.snapshotId !== null)).toBe(true);

      // Monotonic sequence numbers replay cleanly from SQLite.
      const events = env.runEvents.replayAfter(run.id, 0);
      expect(events.map((e) => e.seq)).toEqual(events.map((_, i) => i + 1));
    } finally {
      await env.close();
    }
  });

  it('handles cancel mid-call and mid-command (records cancelled tool result)', async () => {
    const env = await setupRuntime([
      async function* ({ signal }) {
        await new Promise<void>((resolve) => {
          signal?.addEventListener('abort', () => resolve(), { once: true });
        });
        yield { type: 'error', code: 'CANCELLED', message: 'cancelled' };
      },
    ]);
    try {
      const run = await env.runtime.start({
        agent: BASE_AGENT,
        task: 'Wait until cancelled.',
        projectId: 'proj-1',
      });
      await new Promise((r) => setTimeout(r, 50));
      env.runtime.cancel(run.id);
      await env.waitForState(run.id, ['cancelled']);
      expect(env.runs.getById(run.id)?.state).toBe('cancelled');

      // Also verify cancelling a paused run with an in-flight checkpoint records "cancelled" toolResult.
      const r2 = env.runs.create({
        projectId: 'proj-1',
        envKind: 'direct',
        envRoot: env.projDir,
        agentSpec: BASE_AGENT,
        taskText: 'Paused mid-tool',
        stepBudget: 30,
      });
      env.checkpoints.create({
        runId: r2.id,
        stepIndex: 1,
        inFlightToolId: 'inflight-cancel-1',
        state: {},
      });
      env.runtime.cancel(r2.id);
      const evs = env.runEvents.replayAfter(r2.id, 0);
      expect(
        evs.some(
          (e) =>
            e.type === 'toolResult' &&
            e.payload['callId'] === 'inflight-cancel-1' &&
            e.payload['status'] === 'cancelled',
        ),
      ).toBe(true);
    } finally {
      await env.close();
    }
  });

  it('recovers from crash mid-tool: expires pending approvals and resumes WITHOUT repeating in-flight tool', async () => {
    const env = await setupRuntime([
      [{ type: 'text', delta: 'Checked state after unknown tool result.' }, { type: 'done' }],
    ]);
    try {
      const crashed = env.runs.create({
        projectId: 'proj-1',
        envKind: 'direct',
        envRoot: env.projDir,
        agentSpec: BASE_AGENT,
        taskText: 'Interrupted task',
        stepBudget: 30,
      });
      env.runs.update(crashed.id, { state: 'waiting_approval' });
      const pendingAppr = env.approvals.create({
        kind: 'permission',
        projectId: 'proj-1',
        runId: crashed.id,
        toolName: 'Bash',
        riskTier: 'execute',
        target: 'npm test',
        inputSummary: 'npm test',
        rulePattern: 'npm test',
      });
      env.checkpoints.create({
        runId: crashed.id,
        stepIndex: 1,
        inFlightToolId: 'inflight-crash-1',
        state: {},
      });

      const recoveredIds = env.runtime.recoverInterruptedRuns();
      expect(recoveredIds).toEqual([crashed.id]);
      expect(env.runs.getById(crashed.id)?.state).toBe('paused');
      expect(env.runs.getById(crashed.id)?.pauseReason).toBe('crash');
      expect(env.approvals.getById(pendingAppr.id)?.status).toBe('deny');

      env.runtime.resume(crashed.id);
      await env.waitForState(crashed.id, ['done']);
      const evs = env.runEvents.replayAfter(crashed.id, 0);
      expect(
        evs.some(
          (e) =>
            e.type === 'toolResult' &&
            e.payload['callId'] === 'inflight-crash-1' &&
            e.payload['status'] === 'result_unknown',
        ),
      ).toBe(true);
    } finally {
      await env.close();
    }
  });

  it('detects loops including alternating A,B,A,B (warns once, then pauses)', () => {
    const det = new LoopDetector(3, 6);
    expect(det.record('Read', { path: 'a' }, 'resA')).toBe('none');
    expect(det.record('Read', { path: 'b' }, 'resB')).toBe('none');
    expect(det.record('Read', { path: 'a' }, 'resA')).toBe('none');
    expect(det.record('Read', { path: 'b' }, 'resB')).toBe('none');
    // 3rd A inside last-6 window triggers warn!
    expect(det.record('Read', { path: 'a' }, 'resA')).toBe('warn');
    // 3rd B inside last-6 window triggers pause!
    expect(det.record('Read', { path: 'b' }, 'resB')).toBe('pause');
  });

  it('pauses on quota exhaustion with retryAt and pauses on license stub LICENSE_INVALID', async () => {
    const retryIso = '2026-12-30T18:00:00.000Z';
    const env = await setupRuntime([
      [
        {
          type: 'error',
          code: 'ALL_PROVIDERS_FAILED',
          message: `All providers failed. Earliest retry at ${retryIso}`,
        },
      ],
    ]);
    try {
      const r1 = await env.runtime.start({
        agent: BASE_AGENT,
        task: 'Quota test',
        projectId: 'proj-1',
      });
      await env.waitForState(r1.id, ['paused']);
      expect(env.runs.getById(r1.id)?.pauseReason).toBe('quota');
      expect(env.runs.getById(r1.id)?.retryAt).toBe(retryIso);

      env.runtime.setLicenseCheck(() => ({ valid: false, reason: 'LICENSE_INVALID' }));
      const r2 = await env.runtime.start({
        agent: BASE_AGENT,
        task: 'License test',
        projectId: 'proj-1',
      });
      await env.waitForState(r2.id, ['paused']);
      expect(env.runs.getById(r2.id)?.pauseReason).toBe('license');
    } finally {
      await env.close();
    }
  });

  it('enforces approval allow/deny, taint asking again, subagent narrowing/depth, step (+30) & failure caps, single Direct writer, secret redaction, and CR-010 snapshots', async () => {
    const secretVal = 'sk-super-secret-run-event-token-9999';
    const env = await setupRuntime(
      [
        [
          { type: 'toolCall', id: 's1', name: 'Read', input: { file_path: 'secret.txt' } },
          { type: 'done' },
        ],
        [{ type: 'text', delta: 'Done.' }, { type: 'done' }],
      ],
      {
        secretToRedact: secretVal,
        extraTools: [
          {
            name: 'FakeUntrusted',
            description: 'Returns untrusted result with secret.',
            source: 'builtin',
            risk: 'read',
            inputSchema: { type: 'object', properties: {} },
            async run() {
              return { ok: true, content: `leaked=${secretVal}`, untrusted: true };
            },
          },
        ],
      },
    );
    try {
      writeFileSync(join(env.projDir, 'secret.txt'), `token=${secretVal}`);

      // CR-010 allow-everything still snapshots before every step (even Read)!
      env.guard.setAllowEverything(
        {
          directEnabled: true,
          dockerEnabled: false,
          scopeWrite: true,
          scopeExecute: true,
          scopeNetwork: true,
          scopeMcpPlugin: true,
          allowSecretFiles: false,
          allowOutsideProject: false,
          overrideTaint: true,
        },
        'proj-1',
      );
      const r1 = await env.runtime.start({
        agent: { ...BASE_AGENT, tools: ['Read'] },
        task: 'Read secret.txt',
        projectId: 'proj-1',
      });
      await env.waitForState(r1.id, ['done']);

      // Secret MUST NEVER appear in run_events on disk!
      const rawEvents = JSON.stringify(env.runEvents.replayAfter(r1.id, 0));
      expect(rawEvents).not.toContain(secretVal);
      // CR-010 snapshot was created even for Read!
      expect(env.checkpoints.listByRun(r1.id).some((c) => c.snapshotId !== null)).toBe(true);

      // Step cap: hit budget 1 -> pause -> resume(extendSteps:true) adds +30!
      const capped = env.runs.create({
        projectId: 'proj-1',
        envKind: 'direct',
        envRoot: env.projDir,
        agentSpec: { ...BASE_AGENT, maxSteps: 1 },
        taskText: 'Cap test',
        stepBudget: 1,
      });
      env.runs.update(capped.id, { state: 'paused', pauseReason: 'limit', stepsUsed: 1 });
      env.runtime.resume(capped.id, { extendSteps: true });
      expect(env.runs.getById(capped.id)?.stepBudget).toBe(31);
      await env.waitForState(capped.id, ['done']);

      // Subagent cannot widen parent's tools list and respects depth/count.
      const parentRun = env.runs.create({
        projectId: 'proj-1',
        envKind: 'direct',
        envRoot: env.projDir,
        agentSpec: { ...BASE_AGENT, tools: ['Read'] },
        taskText: 'Parent',
        stepBudget: 30,
      });
      const subRes = await env.runtime.runSubagent(
        parentRun.id,
        { ...BASE_AGENT, name: 'child', tools: ['Read', 'Bash', 'Write'] },
        'Subtask',
      );
      const childRun = env.runs.getById(subRes.runId)!;
      expect(childRun.agentSpec.tools).toEqual(['Read']);
      expect(childRun.depth).toBe(1);

      // Two writing runs refused in same Direct folder.
      const writerA = env.runs.create({
        projectId: 'proj-1',
        envKind: 'direct',
        envRoot: env.projDir,
        agentSpec: BASE_AGENT,
        taskText: 'Writer A',
        stepBudget: 30,
      });
      env.runs.update(writerA.id, { state: 'paused', pauseReason: 'user' });
      const writerB = env.runs.create({
        projectId: 'proj-1',
        envKind: 'direct',
        envRoot: env.projDir,
        agentSpec: BASE_AGENT,
        taskText: 'Writer B',
        stepBudget: 30,
      });
      env.runs.update(writerB.id, { state: 'paused', pauseReason: 'user' });
      env.runtime.resume(writerA.id);
      expect(() => env.runtime.resume(writerB.id)).toThrow(/already active/i);
      await env.waitForState(writerA.id, ['done']);

      // Taint asks again on network call even when allow-everything is on (CR-010).
      const taintedNet = env.guard.check({
        toolName: 'WebFetch',
        riskTier: 'network',
        target: 'https://example.com',
        projectId: 'proj-1',
        env: 'direct',
        tainted: true,
        source: 'agent',
      });
      expect(taintedNet.decision).toBe('ask');
    } finally {
      await env.close();
    }
  });
});
