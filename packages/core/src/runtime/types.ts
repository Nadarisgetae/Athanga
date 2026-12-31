import { z } from 'zod';
import type { TaskClass } from '@athanga/shared';
import type { EnvironmentKind } from '../env/types.js';

export const DEFAULT_RUN_MAX_STEPS = 30;
export const DEFAULT_LOOP_WINDOW = 6;
export const DEFAULT_LOOP_THRESHOLD = 3;
export const DEFAULT_MAX_CONSECUTIVE_FAILURES = 5;
export const DEFAULT_SNAPSHOT_TIMEOUT_MS = 15_000;
export const MAX_RUN_EVENT_PAYLOAD_BYTES = 32 * 1024;
export const MAX_SUBAGENT_DEPTH = 2;
export const MAX_SUBAGENTS_PER_RUN = 5;

export const runStateSchema = z.enum([
  'queued',
  'running',
  'waiting_approval',
  'paused',
  'done',
  'failed',
  'cancelled',
]);
export type RunState = z.infer<typeof runStateSchema>;

export const pauseReasonSchema = z.enum([
  'quota',
  'license',
  'limit',
  'loop',
  'user',
  'crash',
  'auth',
  'provider',
  'context_limit',
]);
export type PauseReason = z.infer<typeof pauseReasonSchema>;

/** Exact shape saved on `runs.agent_spec_json` (WP-18 fills this from `.athanga/agents/*.md`). */
export const agentSpecSchema = z.strictObject({
  name: z.string().min(1).max(80),
  instructions: z.string().max(16_000),
  tools: z.array(z.string().min(1)).optional(),
  task: z.enum(['chat', 'code', 'plan', 'summarize', 'title', 'autocomplete']).default('code'),
  model: z.string().min(1).max(160).optional(),
  maxSteps: z.number().int().min(1).max(500).default(DEFAULT_RUN_MAX_STEPS),
  singleToolCallPerTurn: z.boolean().optional(),
});
export type AgentSpec = z.infer<typeof agentSpecSchema>;

export const runLimitsSchema = z.strictObject({
  maxTokens: z.number().int().positive().optional(),
  maxRequests: z.number().int().positive().optional(),
  maxConsecutiveFailures: z.number().int().min(1).max(50).optional(),
  loopThreshold: z.number().int().min(2).max(20).optional(),
});
export type RunLimits = z.infer<typeof runLimitsSchema>;

export interface RunRecord {
  id: string;
  parentRunId: string | null;
  depth: number;
  projectId: string;
  envKind: EnvironmentKind;
  envRoot: string;
  worktreeId: string | null;
  agentSpec: AgentSpec;
  taskText: string;
  state: RunState;
  pauseReason: PauseReason | null;
  pauseDetail: string | null;
  retryAt: string | null;
  tainted: boolean;
  stepsUsed: number;
  stepBudget: number;
  tokensUsed: number;
  requestsUsed: number;
  subagentsSpawned: number;
  consecutiveFailures: number;
  loopWarned: boolean;
  limits: RunLimits;
  closingClaim: string | null;
  errorMessage: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface RunEventRecord {
  id: string;
  runId: string;
  seq: number;
  type: string;
  payload: Record<string, unknown>;
  createdAt: string;
}

export interface CheckpointRecord {
  id: string;
  runId: string;
  stepIndex: number;
  snapshotId: string | null;
  inFlightToolId: string | null;
  state: Record<string, unknown>;
  createdAt: string;
}

/** Optional license check stub (`F-10`, real licensing arrives in `WP-31`). */
export type LicenseCheckFn = () => { valid: boolean; reason?: string | undefined };

export type { TaskClass, EnvironmentKind };
