import { z } from 'zod';
import type { EventBus } from '../event-bus.js';
import { CoreError, defineMethod, type Router } from '../router.js';
import type { AgentRuntime } from '../runtime/engine.js';
import type { RunEventsRepo, RunsRepo } from '../runtime/repositories.js';
import {
  agentSpecSchema,
  pauseReasonSchema,
  runLimitsSchema,
  runStateSchema,
} from '../runtime/types.js';
import type { Service } from '../service.js';

const runSchema = z.strictObject({
  id: z.string(),
  parentRunId: z.string().nullable(),
  depth: z.number(),
  projectId: z.string(),
  envKind: z.enum(['direct', 'worktree', 'docker']),
  envRoot: z.string(),
  worktreeId: z.string().nullable(),
  agentSpec: agentSpecSchema,
  taskText: z.string(),
  state: runStateSchema,
  pauseReason: pauseReasonSchema.nullable(),
  pauseDetail: z.string().nullable(),
  retryAt: z.string().nullable(),
  tainted: z.boolean(),
  stepsUsed: z.number(),
  stepBudget: z.number(),
  tokensUsed: z.number(),
  requestsUsed: z.number(),
  subagentsSpawned: z.number(),
  consecutiveFailures: z.number(),
  loopWarned: z.boolean(),
  limits: runLimitsSchema,
  closingClaim: z.string().nullable(),
  errorMessage: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

const runEventSchema = z.strictObject({
  id: z.string(),
  runId: z.string(),
  seq: z.number(),
  type: z.string(),
  payload: z.record(z.string(), z.unknown()),
  createdAt: z.string(),
});

export const runtimeStartMethod = defineMethod('runtime.start', {
  params: z.strictObject({
    agent: agentSpecSchema,
    task: z.string().min(1).max(50_000),
    /** Takes `projectId` ONLY — never a raw path (WP-17 Condition #4). */
    projectId: z.string().min(1),
    unattended: z.boolean().optional(),
    envOverride: z.enum(['direct', 'worktree', 'docker']).optional(),
    limits: runLimitsSchema.optional(),
  }),
  result: z.strictObject({ run: runSchema }),
});

export const runtimePauseMethod = defineMethod('runtime.pause', {
  params: z.strictObject({ runId: z.string().min(1) }),
  result: z.strictObject({ run: runSchema }),
});

export const runtimeResumeMethod = defineMethod('runtime.resume', {
  params: z.strictObject({
    runId: z.string().min(1),
    extendSteps: z.boolean().optional(),
  }),
  result: z.strictObject({ run: runSchema }),
});

export const runtimeCancelMethod = defineMethod('runtime.cancel', {
  params: z.strictObject({ runId: z.string().min(1) }),
  result: z.strictObject({ run: runSchema }),
});

export const runtimeListMethod = defineMethod('runtime.list', {
  params: z.strictObject({ projectId: z.string().min(1).optional() }),
  result: z.strictObject({ runs: z.array(runSchema) }),
});

export const runtimeGetMethod = defineMethod('runtime.get', {
  params: z.strictObject({ runId: z.string().min(1) }),
  result: z.strictObject({ run: runSchema.nullable() }),
});

export const runtimeReplayMethod = defineMethod('runtime.replay', {
  params: z.strictObject({
    runId: z.string().min(1),
    afterSeq: z.number().int().nonnegative().optional(),
  }),
  result: z.strictObject({ events: z.array(runEventSchema) }),
});

export interface RuntimeServiceHandles {
  runtime: AgentRuntime;
  runs: RunsRepo;
  runEvents: RunEventsRepo;
}

/** Exposes the `runtime.*` RPC namespace (owner `M15`, WP-17). */
export class RuntimeService implements Service {
  readonly name = 'runtime';
  private handles: RuntimeServiceHandles | null = null;

  attach(handles: RuntimeServiceHandles): void {
    this.handles = handles;
  }

  private requireHandles(): RuntimeServiceHandles {
    if (!this.handles) {
      throw new CoreError('ENV_UNAVAILABLE', 'Agent runtime is not initialized yet.');
    }
    return this.handles;
  }

  register(router: Router, _bus: EventBus): void {
    router.register(runtimeStartMethod, 'M15', async (params) => ({
      run: await this.requireHandles().runtime.start(params),
    }));
    router.register(runtimePauseMethod, 'M15', ({ runId }) => ({
      run: this.requireHandles().runtime.pause(runId),
    }));
    router.register(runtimeResumeMethod, 'M15', ({ runId, extendSteps }) => ({
      run: this.requireHandles().runtime.resume(runId, { extendSteps }),
    }));
    router.register(runtimeCancelMethod, 'M15', ({ runId }) => ({
      run: this.requireHandles().runtime.cancel(runId),
    }));
    router.register(runtimeListMethod, 'M15', ({ projectId }) => ({
      runs: this.requireHandles().runs.list(projectId),
    }));
    router.register(runtimeGetMethod, 'M15', ({ runId }) => ({
      run: this.requireHandles().runs.getById(runId),
    }));
    router.register(runtimeReplayMethod, 'M15', ({ runId, afterSeq }) => ({
      events: this.requireHandles().runEvents.replayAfter(runId, afterSeq ?? 0),
    }));
  }

  async stop(): Promise<void> {
    this.handles?.runtime.cancelAll();
    this.handles = null;
  }
}
