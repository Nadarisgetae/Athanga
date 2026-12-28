import { z } from 'zod';

export const riskTierSchema = z.enum([
  'read',
  'read_secret',
  'write',
  'execute',
  'network',
  'mcp',
  'plugin',
]);
export type RiskTier = z.infer<typeof riskTierSchema>;

export const permissionEffectSchema = z.enum(['allow', 'ask', 'deny']);
export type PermissionEffect = z.infer<typeof permissionEffectSchema>;

export const approvalKindSchema = z.enum(['permission', 'plan', 'result']);
export type ApprovalKind = z.infer<typeof approvalKindSchema>;

export const approvalStatusSchema = z.enum(['pending', 'allow_once', 'allow_always', 'deny']);
export type ApprovalStatus = z.infer<typeof approvalStatusSchema>;

export const approvalDecisionSchema = z.enum(['allow_once', 'allow_always', 'deny']);
export type ApprovalDecision = z.infer<typeof approvalDecisionSchema>;

export const actionSourceSchema = z.enum(['agent', 'chat', 'user']);
export type ActionSource = z.infer<typeof actionSourceSchema>;

export const executionEnvKindSchema = z.enum(['direct', 'docker']);
export type ExecutionEnvKind = z.infer<typeof executionEnvKindSchema>;

/**
 * Granular reach & access-control config for "Allow everything" (CR-008).
 * Both Direct and Docker default to OFF; sensitive sub-toggles default to OFF.
 */
export const allowEverythingConfigSchema = z.strictObject({
  directEnabled: z.boolean(),
  dockerEnabled: z.boolean(),
  scopeWrite: z.boolean(),
  scopeExecute: z.boolean(),
  scopeNetwork: z.boolean(),
  scopeMcpPlugin: z.boolean(),
  allowSecretFiles: z.boolean(),
  allowOutsideProject: z.boolean(),
  overrideTaint: z.boolean(),
});
export type AllowEverythingConfig = z.infer<typeof allowEverythingConfigSchema>;

export const DEFAULT_ALLOW_EVERYTHING: AllowEverythingConfig = {
  directEnabled: false,
  dockerEnabled: false,
  scopeWrite: true,
  scopeExecute: false,
  scopeNetwork: false,
  scopeMcpPlugin: false,
  allowSecretFiles: false,
  allowOutsideProject: false,
  overrideTaint: false,
};

export interface PermissionRuleRecord {
  id: string;
  projectId: string | null;
  riskTier: RiskTier;
  toolName: string;
  pattern: string;
  effect: PermissionEffect;
  createdAt: string;
}

export interface ApprovalRecord {
  id: string;
  kind: ApprovalKind;
  status: ApprovalStatus;
  projectId: string | null;
  runId: string | null;
  toolName: string;
  riskTier: RiskTier;
  /** Exact raw command, path, or URL (never the AI's description). */
  target: string;
  inputSummary: string;
  rulePattern: string | null;
  decisionNote: string | null;
  createdAt: string;
  answeredAt: string | null;
}

export interface AuditLogRecord {
  id: string;
  projectId: string | null;
  runId: string | null;
  source: ActionSource;
  toolName: string;
  riskTier: RiskTier;
  target: string;
  inputSummary: string;
  decision: 'allow' | 'ask' | 'deny' | 'allow_once' | 'allow_always';
  matchedRuleId: string | null;
  reason: string;
  tainted: boolean;
  createdAt: string;
}

export interface GuardRequest {
  toolName: string;
  riskTier: RiskTier;
  /** Exact raw command, path, or URL being acted on. */
  target: string;
  inputSummary?: string | undefined;
  projectId?: string | null | undefined;
  runId?: string | null | undefined;
  source?: ActionSource | undefined;
  env?: ExecutionEnvKind | undefined;
  targetOutsideProject?: boolean | undefined;
  /** F-18: set true after a run has read untrusted web/file/MCP content. */
  tainted?: boolean | undefined;
}

export interface GuardDecision {
  decision: 'allow' | 'ask' | 'deny';
  effectiveRiskTier: RiskTier;
  reason: string;
  matchedRuleId: string | null;
  suggestedPattern: string;
}
