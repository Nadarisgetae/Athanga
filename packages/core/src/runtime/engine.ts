import type { ModelGateway } from '@athanga/gateway';
import type { Redactor, ToolDefinition } from '@athanga/shared';
import type { ContextEngine } from '../context/engine.js';
import type { ProjectsLookupRepo } from '../db/repositories.js';
import { DirectEnvironment } from '../env/direct.js';
import type { EnvManager } from '../env/manager.js';
import type { Environment } from '../env/types.js';
import type { EventBus } from '../event-bus.js';
import type { PermissionGuard } from '../permissions/guard.js';
import type { ApprovalsRepo } from '../permissions/repositories.js';
import { CoreError } from '../router.js';
import type { ScopeResolver } from '../scopes/resolver.js';
import type { ToolRegistry } from '../tools/registry.js';
import { ReadTracker, type TodoItem, type ToolContext } from '../tools/types.js';
import { LoopDetector } from './loop-detector.js';
import type { CheckpointsRepo, RunEventsRepo, RunsRepo } from './repositories.js';
import { RunConversationSource } from './run-source.js';
import {
  DEFAULT_LOOP_THRESHOLD,
  DEFAULT_LOOP_WINDOW,
  DEFAULT_MAX_CONSECUTIVE_FAILURES,
  DEFAULT_RUN_MAX_STEPS,
  DEFAULT_SNAPSHOT_TIMEOUT_MS,
  MAX_SUBAGENT_DEPTH,
  MAX_SUBAGENTS_PER_RUN,
  agentSpecSchema,
  type AgentSpec,
  type EnvironmentKind,
  type LicenseCheckFn,
  type PauseReason,
  type RunLimits,
  type RunRecord,
} from './types.js';

export const CLOSING_CLAIM_PREFIX = "Model's own claim (not independently verified):";

export interface AgentRuntimeDeps {
  readonly runs: RunsRepo;
  readonly runEvents: RunEventsRepo;
  readonly checkpoints: CheckpointsRepo;
  readonly projects: ProjectsLookupRepo;
  readonly approvals: ApprovalsRepo;
  readonly gateway: ModelGateway;
  readonly contextEngine: ContextEngine;
  readonly toolRegistry: ToolRegistry;
  readonly scopeResolver: ScopeResolver;
  readonly guard: PermissionGuard;
  readonly envManager: EnvManager;
  readonly redactor: Redactor;
  readonly bus: EventBus;
  /** Optional license check stub (`F-10`, real licensing arrives in `WP-31`). */
  readonly licenseCheck?: LicenseCheckFn | undefined;
  readonly snapshotTimeoutMs?: number | undefined;
  readonly onApprovalRequested?: ((runId: string, approvalId: string) => void) | undefined;
}

export interface StartRunInput {
  agent: AgentSpec;
  task: string;
  projectId: string;
  unattended?: boolean | undefined;
  envOverride?: EnvironmentKind | undefined;
  limits?: RunLimits | undefined;
  parentRunId?: string | null | undefined;
}

interface ActiveRunHandle {
  abort: AbortController;
  pauseRequested: boolean;
  cancelRequested: boolean;
  loopDetector: LoopDetector;
  readTracker: ReadTracker;
  todos: TodoItem[];
  env: Environment;
  isWriting: boolean;
  promise: Promise<void>;
}

function normalizeRoot(p: string): string {
  return process.platform === 'win32' ? p.toLowerCase() : p;
}

function extractRetryAtFromMessage(msg: string): string | null {
  const m = msg.match(/Earliest retry at ([0-9T:.\-Z+]+)/i);
  return m?.[1] ?? null;
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`${label} timed out after ${timeoutMs}ms`)),
      timeoutMs,
    );
    promise.then(
      (val) => {
        clearTimeout(timer);
        resolve(val);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

function intersectToolLists(
  parent: readonly string[] | undefined,
  child: readonly string[] | undefined,
): string[] | undefined {
  if (!parent && !child) return undefined;
  if (!parent) return child ? [...child] : undefined;
  if (!child) return [...parent];
  const parentSet = new Set(parent.map((s) => s.toLowerCase()));
  return child.filter((c) => parentSet.has(c.toLowerCase()));
}

/**
 * Core Agent Runtime (`M15`, WP-17; located in `packages/core/src/runtime/` per `CR-012`).
 * - Complete-reply-only model calls via `ModelGateway.chat({ build: (model) => ... })`.
 * - Persists every step to `runs`, `run_events` (redacted, <= 32 KB, monotonic seq), and `checkpoints`.
 * - Crash recovery expires pending approvals and never repeats an in-flight tool call.
 * - Never merges or discards worktrees (keeps them for user review).
 */
export class AgentRuntime {
  private readonly active = new Map<string, ActiveRunHandle>();
  private readonly directWriters = new Map<string, string>();
  private readonly snapshotTimeoutMs: number;
  private licenseCheck: LicenseCheckFn;

  constructor(private readonly deps: AgentRuntimeDeps) {
    this.snapshotTimeoutMs = deps.snapshotTimeoutMs ?? DEFAULT_SNAPSHOT_TIMEOUT_MS;
    this.licenseCheck = deps.licenseCheck ?? (() => ({ valid: true }));
  }

  /** Replaces the license check hook (used by tests and `WP-31`). */
  setLicenseCheck(fn: LicenseCheckFn): void {
    this.licenseCheck = fn;
  }

  getActiveRunCount(): number {
    return this.active.size;
  }

  cancelAll(): void {
    for (const id of [...this.active.keys()]) {
      this.cancel(id);
    }
  }

  private emit(runId: string, type: string, payload: Record<string, unknown>): void {
    const ev = this.deps.runEvents.append(runId, type, payload);
    this.deps.bus.publish(`run:${runId}`, type, { seq: ev.seq, ...ev.payload });
  }

  private publishAgentSummary(run: RunRecord): void {
    this.deps.bus.publish('agents', 'run', {
      id: run.id,
      parentRunId: run.parentRunId,
      agentName: run.agentSpec.name,
      state: run.state,
      pauseReason: run.pauseReason,
      task: run.taskText.slice(0, 120),
      projectId: run.projectId,
      envKind: run.envKind,
      stepsUsed: run.stepsUsed,
      stepBudget: run.stepBudget,
      tokensUsed: run.tokensUsed,
      tainted: run.tainted,
    });
  }

  private isWritingSpec(spec: AgentSpec): boolean {
    if (!spec.tools || spec.tools.length === 0) {
      return true;
    }
    for (const name of spec.tools) {
      const tool = this.deps.toolRegistry.get(name);
      if (!tool || tool.risk === 'write' || tool.risk === 'execute') {
        return true;
      }
    }
    return false;
  }

  private assertNoDirectWriterConflict(
    envKind: EnvironmentKind,
    envRoot: string,
    isWriting: boolean,
    runId: string,
  ): void {
    if (envKind !== 'direct' || !isWriting) {
      return;
    }
    const key = normalizeRoot(envRoot);
    const holder = this.directWriters.get(key);
    if (holder && holder !== runId) {
      throw new CoreError(
        'PERMISSION_DENIED',
        `Another writing run (${holder.slice(0, 8)}) is already active in this Direct folder. Use a worktree or wait for it to finish.`,
      );
    }
  }

  private acquireDirectWriter(
    envKind: EnvironmentKind,
    envRoot: string,
    isWriting: boolean,
    runId: string,
  ): void {
    if (envKind === 'direct' && isWriting) {
      this.directWriters.set(normalizeRoot(envRoot), runId);
    }
  }

  private releaseDirectWriter(envKind: EnvironmentKind, envRoot: string, runId: string): void {
    if (envKind === 'direct') {
      const key = normalizeRoot(envRoot);
      if (this.directWriters.get(key) === runId) {
        this.directWriters.delete(key);
      }
    }
  }

  /**
   * Startup crash recovery (Condition #5 & #6):
   * Marks interrupted runs as `paused` (`crash`) and expires any pending approvals linked to them
   * so stale approval prompts never auto-approve after restart.
   */
  recoverInterruptedRuns(): string[] {
    const interrupted = this.deps.runs.listInterrupted();
    const ids: string[] = [];
    for (const run of interrupted) {
      this.deps.approvals.expirePendingByRun(run.id, 'expired after Core restart');
      const updated = this.deps.runs.update(run.id, {
        state: 'paused',
        pauseReason: 'crash',
        pauseDetail:
          'Core restarted while this run was active. Resume to check state without repeating in-flight tools.',
      });
      this.emit(run.id, 'state', { state: 'paused', pauseReason: 'crash' });
      this.publishAgentSummary(updated);
      ids.push(run.id);
    }
    return ids;
  }

  async start(input: StartRunInput): Promise<RunRecord> {
    const parsedSpec = agentSpecSchema.parse(input.agent);
    const project = this.deps.envManager.requireProject(input.projectId);

    let parent: RunRecord | null = null;
    let depth = 0;
    let effectiveSpec: AgentSpec = parsedSpec;
    let envKind: EnvironmentKind;
    let envRoot: string;
    let worktreeId: string | null = null;
    let initialTainted = false;

    if (input.parentRunId) {
      parent = this.deps.runs.getById(input.parentRunId);
      if (!parent) {
        throw new CoreError('NOT_FOUND', `Parent run not found: ${input.parentRunId}`);
      }
      if (parent.depth >= MAX_SUBAGENT_DEPTH) {
        throw new CoreError(
          'INVALID_PARAMS',
          `Maximum subagent depth (${MAX_SUBAGENT_DEPTH}) reached.`,
        );
      }
      if (parent.subagentsSpawned >= MAX_SUBAGENTS_PER_RUN) {
        throw new CoreError(
          'INVALID_PARAMS',
          `Maximum subagent count per run (${MAX_SUBAGENTS_PER_RUN}) reached.`,
        );
      }
      depth = parent.depth + 1;
      // Subagent can NEVER widen parent permissions/tools (Condition #13).
      const narrowedTools = intersectToolLists(parent.agentSpec.tools, parsedSpec.tools);
      effectiveSpec = {
        ...parsedSpec,
        ...(narrowedTools ? { tools: narrowedTools } : {}),
        maxSteps: Math.min(parsedSpec.maxSteps, parent.agentSpec.maxSteps),
      };
      envKind = parent.envKind;
      envRoot = parent.envRoot;
      worktreeId = parent.worktreeId;
      initialTainted = parent.tainted;
      this.deps.runs.update(parent.id, { subagentsSpawned: parent.subagentsSpawned + 1 });
    } else {
      const policy = await this.deps.envManager.selectPolicy({
        projectId: project.id,
        taskKind: 'agent',
        unattended: input.unattended,
        override: input.envOverride,
      });
      if (!policy.available && policy.requiresConfirmation) {
        throw new CoreError(
          'ENV_UNAVAILABLE',
          policy.warning ?? 'Requested environment is not available.',
        );
      }
      envKind = policy.kind;
      if (envKind === 'worktree') {
        const wtEnv = await this.deps.envManager.requireWorktrees().create({
          projectId: project.id,
          projectRoot: project.path,
          label: `run:${parsedSpec.name}`,
        });
        envRoot = wtEnv.root;
        worktreeId = wtEnv.record.id;
      } else {
        envRoot = project.path;
      }
    }

    const isWriting = this.isWritingSpec(effectiveSpec);
    if (!parent) {
      this.assertNoDirectWriterConflict(envKind, envRoot, isWriting, 'new');
    }

    const record = this.deps.runs.create({
      parentRunId: parent?.id ?? null,
      depth,
      projectId: project.id,
      envKind,
      envRoot,
      worktreeId,
      agentSpec: effectiveSpec,
      taskText: input.task,
      stepBudget: effectiveSpec.maxSteps || DEFAULT_RUN_MAX_STEPS,
      tainted: initialTainted,
      limits: input.limits,
    });

    this.emit(record.id, 'state', {
      state: 'queued',
      envKind,
      worktreeId,
      agent: effectiveSpec.name,
    });
    this.launchLoop(record.id, isWriting, Boolean(parent));
    return this.deps.runs.getById(record.id)!;
  }

  /** Starts a child subagent and waits for its concise result (rolling steps/tokens into parent). */
  async runSubagent(
    parentRunId: string,
    agent: AgentSpec,
    task: string,
  ): Promise<{ runId: string; state: string; summary: string }> {
    const child = await this.start({
      agent,
      task,
      projectId: this.deps.runs.getById(parentRunId)?.projectId ?? '',
      parentRunId,
    });
    const handle = this.active.get(child.id);
    if (handle) {
      await handle.promise;
    }
    const final = this.deps.runs.getById(child.id)!;
    const parent = this.deps.runs.getById(parentRunId);
    if (parent) {
      this.deps.runs.update(parent.id, {
        stepsUsed: parent.stepsUsed + final.stepsUsed,
        tokensUsed: parent.tokensUsed + final.tokensUsed,
        tainted: parent.tainted || final.tainted,
      });
    }
    return {
      runId: final.id,
      state: final.state,
      summary:
        final.closingClaim ??
        final.pauseDetail ??
        final.errorMessage ??
        `Subagent finished (${final.state}).`,
    };
  }

  pause(runId: string): RunRecord {
    const run = this.deps.runs.getById(runId);
    if (!run) {
      throw new CoreError('NOT_FOUND', `Run not found: ${runId}`);
    }
    const handle = this.active.get(runId);
    if (handle) {
      handle.pauseRequested = true;
      handle.abort.abort();
      return this.deps.runs.getById(runId)!;
    }
    if (run.state === 'queued' || run.state === 'running' || run.state === 'waiting_approval') {
      this.deps.approvals.expirePendingByRun(runId, 'paused by user');
      const updated = this.deps.runs.update(runId, {
        state: 'paused',
        pauseReason: 'user',
        pauseDetail: 'Paused by user.',
      });
      this.emit(runId, 'state', { state: 'paused', pauseReason: 'user' });
      this.publishAgentSummary(updated);
      return updated;
    }
    return run;
  }

  resume(runId: string, opts: { extendSteps?: boolean | undefined } = {}): RunRecord {
    const run = this.deps.runs.getById(runId);
    if (!run) {
      throw new CoreError('NOT_FOUND', `Run not found: ${runId}`);
    }
    if (run.state !== 'paused') {
      throw new CoreError('INVALID_PARAMS', `Only paused runs can resume (current: ${run.state}).`);
    }
    if (this.active.has(runId)) {
      return run;
    }

    const isWriting = this.isWritingSpec(run.agentSpec);
    if (!run.parentRunId) {
      this.assertNoDirectWriterConflict(run.envKind, run.envRoot, isWriting, run.id);
    }

    // Grant another +30 steps when continuing after hitting the step cap (Condition #11).
    const nextBudget = opts.extendSteps ? run.stepBudget + DEFAULT_RUN_MAX_STEPS : run.stepBudget;

    // If a tool was in-flight at crash time, inject `result_unknown` and NEVER repeat it (F-26).
    const latestCp = this.deps.checkpoints.latestForRun(runId);
    if (latestCp?.inFlightToolId) {
      this.emit(runId, 'toolResult', {
        callId: latestCp.inFlightToolId,
        status: 'result_unknown',
        content:
          'Previous Core run stopped while this tool was executing. Its result is unknown; do NOT blindly repeat it — inspect the workspace first.',
      });
      this.deps.checkpoints.clearInFlight(latestCp.id);
    }

    this.deps.runs.update(runId, {
      state: 'running',
      pauseReason: null,
      pauseDetail: null,
      retryAt: null,
      stepBudget: nextBudget,
      consecutiveFailures: run.pauseReason === 'limit' ? 0 : run.consecutiveFailures,
      loopWarned: run.pauseReason === 'loop' ? false : run.loopWarned,
    });
    this.emit(runId, 'state', {
      state: 'running',
      resumed: true,
      stepBudget: nextBudget,
    });
    this.launchLoop(runId, isWriting, Boolean(run.parentRunId));
    return this.deps.runs.getById(runId)!;
  }

  cancel(runId: string): RunRecord {
    const run = this.deps.runs.getById(runId);
    if (!run) {
      throw new CoreError('NOT_FOUND', `Run not found: ${runId}`);
    }
    if (run.state === 'done' || run.state === 'failed' || run.state === 'cancelled') {
      return run;
    }

    // Expire any waiting approval immediately so the approval waiter unblocks (Condition #5).
    this.deps.approvals.expirePendingByRun(runId, 'cancelled by user');

    const handle = this.active.get(runId);
    if (handle) {
      handle.cancelRequested = true;
      handle.abort.abort();
      return this.deps.runs.getById(runId)!;
    }

    // Record cancelled tool result if a tool was marked in-flight (Condition #14).
    const latestCp = this.deps.checkpoints.latestForRun(runId);
    if (latestCp?.inFlightToolId) {
      this.emit(runId, 'toolResult', {
        callId: latestCp.inFlightToolId,
        status: 'cancelled',
        content: 'Tool call cancelled by user.',
      });
      this.deps.checkpoints.clearInFlight(latestCp.id);
    }

    this.releaseDirectWriter(run.envKind, run.envRoot, runId);
    const updated = this.deps.runs.update(runId, {
      state: 'cancelled',
      pauseReason: null,
      pauseDetail: 'Cancelled by user.',
    });
    this.emit(runId, 'state', { state: 'cancelled' });
    this.publishAgentSummary(updated);
    return updated;
  }

  private launchLoop(runId: string, isWriting: boolean, isSubagent: boolean): void {
    const run = this.deps.runs.getById(runId)!;
    if (!isSubagent) {
      this.acquireDirectWriter(run.envKind, run.envRoot, isWriting, runId);
    }
    const env = new DirectEnvironment(run.envRoot, this.deps.envManager.git);
    const abort = new AbortController();
    const handle: ActiveRunHandle = {
      abort,
      pauseRequested: false,
      cancelRequested: false,
      loopDetector: new LoopDetector(
        run.limits.loopThreshold ?? DEFAULT_LOOP_THRESHOLD,
        DEFAULT_LOOP_WINDOW,
        run.loopWarned,
      ),
      readTracker: new ReadTracker(),
      todos: [],
      env,
      isWriting,
      promise: Promise.resolve(),
    };
    this.active.set(runId, handle);
    handle.promise = this.runLoop(runId, handle, isSubagent).finally(() => {
      this.active.delete(runId);
      if (!isSubagent) {
        this.releaseDirectWriter(run.envKind, run.envRoot, runId);
      }
      void env.dispose();
    });
  }

  private pauseRun(
    runId: string,
    reason: PauseReason,
    detail: string,
    retryAt: string | null = null,
  ): void {
    const updated = this.deps.runs.update(runId, {
      state: 'paused',
      pauseReason: reason,
      pauseDetail: this.deps.redactor.redactString(detail),
      retryAt,
    });
    this.emit(runId, 'state', { state: 'paused', pauseReason: reason, detail, retryAt });
    this.publishAgentSummary(updated);
  }

  private async maybeTakeSnapshot(
    run: RunRecord,
    toolRiskHasWriteOrExec: boolean,
  ): Promise<{ snapshotId: string | null; fatal: boolean; notice?: string }> {
    const allowAll = this.deps.guard.getAllowEverything(run.projectId);
    const allowAllOn = run.envKind === 'docker' ? allowAll.dockerEnabled : allowAll.directEnabled;
    if (!toolRiskHasWriteOrExec && !allowAllOn) {
      return { snapshotId: null, fatal: false };
    }
    const snapSvc = this.deps.envManager.snapshots;
    if (!snapSvc) {
      return allowAllOn
        ? {
            snapshotId: null,
            fatal: true,
            notice: 'Snapshot service unavailable while CR-010 allow-everything is ON.',
          }
        : { snapshotId: null, fatal: false };
    }
    try {
      const res = await withTimeout(
        snapSvc.create({
          projectId: run.projectId,
          envRoot: run.envRoot,
          label: `run ${run.id.slice(0, 8)} step ${run.stepsUsed + 1}`,
          kind: 'step',
        }),
        this.snapshotTimeoutMs,
        'Snapshot',
      );
      return { snapshotId: res.snapshot.id, fatal: false };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return { snapshotId: null, fatal: allowAllOn, notice: `Snapshot skipped/failed: ${msg}` };
    }
  }

  private async runLoop(
    runId: string,
    handle: ActiveRunHandle,
    isSubagent: boolean,
  ): Promise<void> {
    const source = new RunConversationSource(
      runId,
      this.deps.runs,
      this.deps.runEvents,
      this.deps.projects,
    );

    let running = this.deps.runs.update(runId, { state: 'running' });
    this.publishAgentSummary(running);

    while (true) {
      running = this.deps.runs.getById(runId)!;
      if (handle.cancelRequested) {
        const cancelled = this.deps.runs.update(runId, { state: 'cancelled' });
        this.emit(runId, 'state', { state: 'cancelled' });
        this.publishAgentSummary(cancelled);
        return;
      }
      if (handle.pauseRequested) {
        this.pauseRun(runId, 'user', 'Paused by user.');
        return;
      }

      // License check hook (`F-10`, stub until `WP-31`).
      const lic = this.licenseCheck();
      if (!lic.valid) {
        this.pauseRun(runId, 'license', lic.reason ?? 'License invalid (LICENSE_INVALID).');
        return;
      }

      // Step cap & optional token / request caps (Conditions #11 & Q2).
      if (running.stepsUsed >= running.stepBudget) {
        this.pauseRun(
          runId,
          'limit',
          `Reached step limit (${running.stepBudget}). Resume with extendSteps to grant +${DEFAULT_RUN_MAX_STEPS} more steps.`,
        );
        return;
      }
      if (
        running.limits.maxTokens !== undefined &&
        running.tokensUsed >= running.limits.maxTokens
      ) {
        this.pauseRun(runId, 'limit', `Reached token cap (${running.limits.maxTokens}).`);
        return;
      }
      if (
        running.limits.maxRequests !== undefined &&
        running.requestsUsed >= running.limits.maxRequests
      ) {
        this.pauseRun(runId, 'limit', `Reached request cap (${running.limits.maxRequests}).`);
        return;
      }

      // Resolve allowed tools (M11 scope narrowed by AgentSpec.tools).
      const allInfos = this.deps.toolRegistry.list();
      const scopeRes = this.deps.scopeResolver.resolve(
        {
          mode: 'agent',
          projectId: running.projectId,
          agentId: running.agentSpec.name,
          agentAllowedTools: running.agentSpec.tools ?? null,
        },
        allInfos.map((t) => {
          const full = this.deps.toolRegistry.get(t.name);
          return {
            name: t.name,
            source: t.source,
            risk: t.risk,
            parentServerId: full?.parentServerId,
            parentPluginId: full?.parentPluginId,
          };
        }),
      );
      const allowedTools: ToolDefinition[] = allInfos
        .filter((t) => scopeRes.enabledNames.includes(t.name))
        .map(({ enabled: _e, ...def }) => def);

      const sysPrompt = [
        running.agentSpec.instructions,
        handle.todos.length > 0
          ? `Current task list:\n${handle.todos.map((t) => `- [${t.status}] ${t.content}`).join('\n')}`
          : '',
        'When finished with the task, state clearly what you checked (e.g. test results or files reviewed).',
      ]
        .filter(Boolean)
        .join('\n\n');

      // Logical request count increments by 1 per loop call (NOT per internal gateway retry).
      this.deps.runs.update(runId, { requestsUsed: running.requestsUsed + 1 });

      let assistantText = '';
      const toolCalls: Array<{ id: string; name: string; input: Record<string, unknown> }> = [];
      let usageIn = 0;
      let usageOut = 0;
      let streamError: { code: string; message: string } | null = null;
      let shrunkOnce = false;

      const gatewayTask: 'code' | 'plan' | 'fast' | 'summarize' =
        running.agentSpec.task === 'code' ||
        running.agentSpec.task === 'plan' ||
        running.agentSpec.task === 'summarize'
          ? running.agentSpec.task
          : 'fast';
      const callModel = async (keepRecent?: number) => {
        assistantText = '';
        toolCalls.length = 0;
        streamError = null;
        for await (const ev of this.deps.gateway.chat({
          task: gatewayTask,
          tools: allowedTools,
          signal: handle.abort.signal,
          build: async (model) => {
            const built = await this.deps.contextEngine.build(source, {
              contextSize: model.contextTokens,
              replyReserve: 1_024,
              systemPrompt: sysPrompt,
              tools: allowedTools,
              keepRecentMessages: keepRecent ?? 6,
              signal: handle.abort.signal,
            });
            return {
              model: running.agentSpec.model ?? model.model,
              system: built.system,
              messages: built.messages,
              tools: built.tools,
            };
          },
        })) {
          if (ev.type === 'reset') {
            assistantText = '';
            toolCalls.length = 0;
          } else if (ev.type === 'text') {
            assistantText += ev.delta;
          } else if (ev.type === 'toolCall') {
            const inputObj = (
              ev.input && typeof ev.input === 'object' && !Array.isArray(ev.input) ? ev.input : {}
            ) as Record<string, unknown>;
            toolCalls.push({ id: ev.id, name: ev.name, input: inputObj });
          } else if (ev.type === 'usage') {
            usageIn += ev.usage.inputTokens;
            usageOut += ev.usage.outputTokens;
          } else if (ev.type === 'error') {
            streamError = { code: ev.code, message: ev.message };
          }
        }
      };

      try {
        await callModel();
      } catch (err) {
        if (handle.cancelRequested) {
          const cancelled = this.deps.runs.update(runId, { state: 'cancelled' });
          this.emit(runId, 'state', { state: 'cancelled' });
          this.publishAgentSummary(cancelled);
          return;
        }
        if (handle.pauseRequested) {
          this.pauseRun(runId, 'user', 'Paused by user.');
          return;
        }
        const msg = err instanceof Error ? err.message : String(err);
        if (msg.includes('CONTEXT_TOO_LARGE') && !shrunkOnce) {
          shrunkOnce = true;
          try {
            await callModel(2);
          } catch (retryErr) {
            this.pauseRun(
              runId,
              'context_limit',
              retryErr instanceof Error ? retryErr.message : String(retryErr),
            );
            return;
          }
        } else {
          this.pauseRun(runId, 'provider', msg);
          return;
        }
      }

      if (streamError !== null) {
        const { code, message } = streamError as { code: string; message: string };
        if (handle.cancelRequested || code === 'CANCELLED') {
          if (handle.pauseRequested) {
            this.pauseRun(runId, 'user', 'Paused by user.');
            return;
          }
          const cancelled = this.deps.runs.update(runId, { state: 'cancelled' });
          this.emit(runId, 'state', { state: 'cancelled' });
          this.publishAgentSummary(cancelled);
          return;
        }
        if (code === 'CONTEXT_TOO_LARGE' && !shrunkOnce) {
          await callModel(2);
          if (streamError !== null) {
            this.pauseRun(runId, 'context_limit', (streamError as { message: string }).message);
            return;
          }
        } else if (code === 'LICENSE_INVALID') {
          this.pauseRun(runId, 'license', message);
          return;
        } else if (code === 'PROVIDER_RATE_LIMIT') {
          this.pauseRun(runId, 'quota', message, extractRetryAtFromMessage(message));
          return;
        } else if (code === 'PROVIDER_AUTH') {
          this.pauseRun(runId, 'auth', message);
          return;
        } else if (code === 'TOOL_INVALID_INPUT') {
          // Condition #12: unrepairable tool call returns error to model & counts toward 5-in-a-row cap.
          const fails = this.deps.runs.getById(runId)!.consecutiveFailures + 1;
          this.emit(runId, 'message', {
            role: 'user',
            text: `Tool call could not be parsed or validated: ${message}`,
          });
          this.deps.runs.update(runId, {
            stepsUsed: running.stepsUsed + 1,
            tokensUsed: running.tokensUsed + usageIn + usageOut,
            consecutiveFailures: fails,
          });
          const maxFail = running.limits.maxConsecutiveFailures ?? DEFAULT_MAX_CONSECUTIVE_FAILURES;
          if (fails >= maxFail) {
            this.pauseRun(runId, 'limit', `Stopped after ${fails} consecutive tool failures.`);
            return;
          }
          continue;
        } else if (code === 'ALL_PROVIDERS_FAILED') {
          const retryAt = extractRetryAtFromMessage(message);
          this.pauseRun(runId, retryAt ? 'quota' : 'provider', message, retryAt);
          return;
        } else {
          this.pauseRun(runId, 'provider', `${code}: ${message}`);
          return;
        }
      }

      if (assistantText.trim().length > 0) {
        this.emit(runId, 'message', { role: 'assistant', text: assistantText });
      }

      const freshBeforeTools = this.deps.runs.getById(runId)!;
      const tokensDelta = usageIn + usageOut;

      // No tool calls -> finish cleanly with labeled closing claim (Condition #16).
      if (toolCalls.length === 0) {
        const claim = `${CLOSING_CLAIM_PREFIX} ${assistantText.trim() || 'Completed without further tool calls.'}`;
        const done = this.deps.runs.update(runId, {
          state: 'done',
          stepsUsed: freshBeforeTools.stepsUsed + 1,
          tokensUsed: freshBeforeTools.tokensUsed + tokensDelta,
          closingClaim: claim,
        });
        this.emit(runId, 'state', { state: 'done', closingClaim: claim });
        this.publishAgentSummary(done);
        return;
      }

      const callsToRun = running.agentSpec.singleToolCallPerTurn
        ? toolCalls.slice(0, 1)
        : toolCalls;

      // Snapshot before any step containing a write or execute tool (and always under CR-010).
      const hasWriteOrExec = callsToRun.some((tc) => {
        const t = this.deps.toolRegistry.get(tc.name);
        return t?.risk === 'write' || t?.risk === 'execute';
      });
      const snapOutcome = await this.maybeTakeSnapshot(freshBeforeTools, hasWriteOrExec);
      if (snapOutcome.notice) {
        this.emit(runId, 'notice', { message: snapOutcome.notice });
      }
      if (snapOutcome.fatal) {
        this.pauseRun(runId, 'limit', snapOutcome.notice ?? 'Required snapshot failed.');
        return;
      }

      let consecutiveFailures = freshBeforeTools.consecutiveFailures;
      let tainted = freshBeforeTools.tainted;
      let loopPaused = false;

      for (const tc of callsToRun) {
        if (handle.cancelRequested) {
          this.emit(runId, 'toolResult', {
            callId: tc.id,
            status: 'cancelled',
            content: 'Tool call cancelled by user.',
          });
          const cancelled = this.deps.runs.update(runId, { state: 'cancelled' });
          this.emit(runId, 'state', { state: 'cancelled' });
          this.publishAgentSummary(cancelled);
          return;
        }

        // Persist toolCall + checkpoint with inFlightToolId BEFORE running (crash safety F-26!).
        this.emit(runId, 'toolCall', { callId: tc.id, name: tc.name, input: tc.input });
        const cp = this.deps.checkpoints.create({
          runId,
          stepIndex: freshBeforeTools.stepsUsed + 1,
          snapshotId: snapOutcome.snapshotId,
          inFlightToolId: tc.id,
          state: { tainted, stepBudget: freshBeforeTools.stepBudget },
        });

        const toolCtx: ToolContext = {
          mode: 'agent',
          projectId: freshBeforeTools.projectId,
          agentId: freshBeforeTools.agentSpec.name,
          agentAllowedTools: freshBeforeTools.agentSpec.tools ?? null,
          runId,
          env: handle.env,
          envKind: freshBeforeTools.envKind === 'docker' ? 'docker' : 'direct',
          signal: handle.abort.signal,
          readTracker: handle.readTracker,
          todos: handle.todos,
          tainted,
        };

        const result = await this.deps.toolRegistry.invoke(tc.name, tc.input, toolCtx);
        this.deps.checkpoints.clearInFlight(cp.id);

        if (handle.cancelRequested) {
          this.emit(runId, 'toolResult', {
            callId: tc.id,
            status: 'cancelled',
            content: 'Tool call cancelled by user.',
          });
          const cancelled = this.deps.runs.update(runId, { state: 'cancelled' });
          this.emit(runId, 'state', { state: 'cancelled' });
          this.publishAgentSummary(cancelled);
          return;
        }

        if (toolCtx.tainted || result.untrusted) {
          tainted = true;
          this.deps.runs.update(runId, { tainted: true });
        }

        this.emit(runId, 'toolResult', {
          callId: tc.id,
          name: tc.name,
          ok: result.ok,
          untrusted: Boolean(result.untrusted),
          content: result.content,
        });

        if (result.ok) {
          consecutiveFailures = 0;
        } else {
          consecutiveFailures += 1;
        }

        const loopAction = handle.loopDetector.record(tc.name, tc.input, result.content);
        if (loopAction === 'warn') {
          this.deps.runs.update(runId, { loopWarned: true });
          this.emit(runId, 'message', {
            role: 'user',
            text: `Loop warning: you repeated "${tc.name}" with the same input and result. Try a different approach or explain why you are stuck.`,
          });
        } else if (loopAction === 'pause') {
          loopPaused = true;
          break;
        }

        const maxFail = running.limits.maxConsecutiveFailures ?? DEFAULT_MAX_CONSECUTIVE_FAILURES;
        if (consecutiveFailures >= maxFail) {
          this.deps.runs.update(runId, {
            stepsUsed: freshBeforeTools.stepsUsed + 1,
            tokensUsed: freshBeforeTools.tokensUsed + tokensDelta,
            consecutiveFailures,
            tainted,
          });
          this.pauseRun(
            runId,
            'limit',
            `Paused after ${consecutiveFailures} consecutive tool failures.`,
          );
          return;
        }
      }

      const stepUpdated = this.deps.runs.update(runId, {
        stepsUsed: freshBeforeTools.stepsUsed + 1,
        tokensUsed: freshBeforeTools.tokensUsed + tokensDelta,
        consecutiveFailures,
        tainted,
      });
      this.publishAgentSummary(stepUpdated);

      if (loopPaused) {
        this.pauseRun(
          runId,
          'loop',
          'Paused because the agent repeated the same tool call and result after a warning.',
        );
        return;
      }

      // Note: parent roll-up happens in runSubagent() once child completes.
      void isSubagent;
    }
  }
}
