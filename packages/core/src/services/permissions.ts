import type { Redactor } from '@athanga/shared';
import { z } from 'zod';
import type { EventBus } from '../event-bus.js';
import type { PermissionGuard } from '../permissions/guard.js';
import type {
  ApprovalsRepo,
  AuditLogRepo,
  PermissionRulesRepo,
} from '../permissions/repositories.js';
import {
  actionSourceSchema,
  allowEverythingConfigSchema,
  approvalDecisionSchema,
  approvalKindSchema,
  executionEnvKindSchema,
  permissionEffectSchema,
  riskTierSchema,
  type ApprovalRecord,
  type PermissionRuleRecord,
} from '../permissions/types.js';
import { CoreError, defineMethod, type Router } from '../router.js';
import type { Service } from '../service.js';

const ruleSchema = z.strictObject({
  id: z.string(),
  projectId: z.string().nullable(),
  riskTier: riskTierSchema,
  toolName: z.string(),
  pattern: z.string(),
  effect: permissionEffectSchema,
  createdAt: z.string(),
});

const approvalSchema = z.strictObject({
  id: z.string(),
  kind: approvalKindSchema,
  status: z.enum(['pending', 'allow_once', 'allow_always', 'deny']),
  projectId: z.string().nullable(),
  runId: z.string().nullable(),
  toolName: z.string(),
  riskTier: riskTierSchema,
  target: z.string(),
  inputSummary: z.string(),
  rulePattern: z.string().nullable(),
  decisionNote: z.string().nullable(),
  createdAt: z.string(),
  answeredAt: z.string().nullable(),
});

const auditSchema = z.strictObject({
  id: z.string(),
  projectId: z.string().nullable(),
  runId: z.string().nullable(),
  source: actionSourceSchema,
  toolName: z.string(),
  riskTier: riskTierSchema,
  target: z.string(),
  inputSummary: z.string(),
  decision: z.enum(['allow', 'ask', 'deny', 'allow_once', 'allow_always']),
  matchedRuleId: z.string().nullable(),
  reason: z.string(),
  tainted: z.boolean(),
  createdAt: z.string(),
});

export const permissionsGetConfigMethod = defineMethod('permissions.getConfig', {
  params: z.strictObject({
    projectId: z.string().nullable().optional(),
  }),
  result: z.strictObject({
    allowEverything: allowEverythingConfigSchema,
    acceptEdits: z.boolean(),
  }),
});

export const permissionsSetAllowEverythingMethod = defineMethod('permissions.setAllowEverything', {
  params: allowEverythingConfigSchema,
  result: z.strictObject({
    ok: z.literal(true),
    allowEverything: allowEverythingConfigSchema,
  }),
});

export const permissionsSetAcceptEditsMethod = defineMethod('permissions.setAcceptEdits', {
  params: z.strictObject({
    projectId: z.string().min(1),
    enabled: z.boolean(),
  }),
  result: z.strictObject({ ok: z.literal(true) }),
});

export const permissionsListRulesMethod = defineMethod('permissions.listRules', {
  params: z.strictObject({
    projectId: z.string().nullable().optional(),
  }),
  result: z.strictObject({ rules: z.array(ruleSchema) }),
});

export const permissionsAddRuleMethod = defineMethod('permissions.addRule', {
  params: z.strictObject({
    projectId: z.string().nullable(),
    riskTier: riskTierSchema,
    toolName: z.string().min(1),
    pattern: z.string().min(1),
    effect: permissionEffectSchema,
  }),
  result: z.strictObject({ rule: ruleSchema }),
});

export const permissionsRemoveRuleMethod = defineMethod('permissions.removeRule', {
  params: z.strictObject({ id: z.string().min(1) }),
  result: z.strictObject({ ok: z.literal(true) }),
});

export const permissionsListAuditMethod = defineMethod('permissions.listAudit', {
  params: z.strictObject({
    limit: z.number().int().min(1).max(200).optional(),
    offset: z.number().int().min(0).optional(),
    decision: z.enum(['allow', 'ask', 'deny']).optional(),
    query: z.string().max(200).optional(),
  }),
  result: z.strictObject({
    entries: z.array(auditSchema),
    hasMore: z.boolean(),
    nextOffset: z.number().int().nonnegative().nullable(),
  }),
});

export const permissionsTestFakeToolMethod = defineMethod('permissions.testFakeTool', {
  params: z.strictObject({
    riskTier: riskTierSchema,
    target: z.string().min(1),
    toolName: z.string().min(1).optional(),
    projectId: z.string().nullable().optional(),
    env: executionEnvKindSchema.optional(),
    tainted: z.boolean().optional(),
    source: actionSourceSchema.optional(),
    targetOutsideProject: z.boolean().optional(),
  }),
  result: z.strictObject({
    decision: z.enum(['allow', 'ask', 'deny']),
    effectiveRiskTier: riskTierSchema,
    reason: z.string(),
    matchedRuleId: z.string().nullable(),
    approvalId: z.string().nullable(),
  }),
});

export const approvalsListMethod = defineMethod('approvals.list', {
  params: z.strictObject({
    status: z.enum(['pending', 'all']).optional(),
  }),
  result: z.strictObject({ approvals: z.array(approvalSchema) }),
});

export const approvalsAnswerMethod = defineMethod('approvals.answer', {
  params: z.strictObject({
    id: z.string().min(1),
    decision: approvalDecisionSchema,
    pattern: z.string().min(1).optional(),
    note: z.string().max(1000).optional(),
  }),
  result: z.strictObject({
    approval: approvalSchema,
    createdRule: ruleSchema.nullable(),
  }),
});

export interface PermissionsServiceHandles {
  guard: PermissionGuard;
  rules: PermissionRulesRepo;
  approvals: ApprovalsRepo;
  audit: AuditLogRepo;
  redactor: Redactor;
}

/**
 * Exposes `permissions.*` and `approvals.*` (owner `M12`, WP-09) and publishes events on
 * the `approvals` stream. Pending approvals persist in SQLite across reloads/restarts and
 * resolve independently without blocking unrelated runs.
 */
export class PermissionsService implements Service {
  readonly name = 'permissions';

  private handles: PermissionsServiceHandles | null = null;
  private bus: EventBus | null = null;
  private readonly waiters = new Map<string, Set<(approval: ApprovalRecord) => void>>();

  attach(handles: PermissionsServiceHandles): void {
    this.handles = handles;
  }

  private requireHandles(): { h: PermissionsServiceHandles; bus: EventBus } {
    if (!this.handles || !this.bus) {
      throw new CoreError('ENV_UNAVAILABLE', 'Permissions service is not initialized yet');
    }
    return { h: this.handles, bus: this.bus };
  }

  /** Creates a persistent pending approval and broadcasts it on the `approvals` stream. */
  createApproval(input: {
    kind?: ApprovalRecord['kind'] | undefined;
    projectId: string | null;
    runId?: string | null | undefined;
    toolName: string;
    riskTier: ApprovalRecord['riskTier'];
    target: string;
    inputSummary?: string | undefined;
    rulePattern?: string | null | undefined;
  }): ApprovalRecord {
    const { h, bus } = this.requireHandles();
    const approval = h.approvals.create({
      kind: input.kind,
      projectId: input.projectId,
      runId: input.runId,
      toolName: input.toolName,
      riskTier: input.riskTier,
      target: h.redactor.redactString(input.target),
      inputSummary: h.redactor.redactString(input.inputSummary ?? input.target),
      rulePattern: input.rulePattern,
    });
    bus.publish('approvals', 'created', { approval });
    return approval;
  }

  /** Non-blocking wait until a specific pending approval is answered (or aborted). */
  waitForApproval(approvalId: string, signal?: AbortSignal): Promise<ApprovalRecord> {
    const { h } = this.requireHandles();
    const current = h.approvals.getById(approvalId);
    if (!current) {
      return Promise.reject(new CoreError('NOT_FOUND', `Approval not found: ${approvalId}`));
    }
    if (current.status !== 'pending') {
      return Promise.resolve(current);
    }

    return new Promise<ApprovalRecord>((resolve, reject) => {
      let set = this.waiters.get(approvalId);
      if (!set) {
        set = new Set();
        this.waiters.set(approvalId, set);
      }

      const onAnswered = (record: ApprovalRecord) => {
        signal?.removeEventListener('abort', onAbort);
        resolve(record);
      };
      const onAbort = () => {
        set?.delete(onAnswered);
        if (set && set.size === 0) {
          this.waiters.delete(approvalId);
        }
        reject(new CoreError('CANCELLED', 'Approval wait cancelled'));
      };

      set.add(onAnswered);
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  }

  register(router: Router, bus: EventBus): void {
    this.bus = bus;

    router.register(permissionsGetConfigMethod, 'M12', (params) => {
      const { h } = this.requireHandles();
      return {
        allowEverything: h.guard.getAllowEverything(),
        acceptEdits: h.guard.isAcceptEditsEnabled(params.projectId),
      };
    });

    router.register(permissionsSetAllowEverythingMethod, 'M12', (params) => {
      const { h } = this.requireHandles();
      const updated = h.guard.setAllowEverything(params);
      return { ok: true as const, allowEverything: updated };
    });

    router.register(permissionsSetAcceptEditsMethod, 'M12', (params) => {
      const { h } = this.requireHandles();
      h.guard.setAcceptEdits(params.projectId, params.enabled);
      return { ok: true as const };
    });

    router.register(permissionsListRulesMethod, 'M12', (params) => {
      const { h } = this.requireHandles();
      return { rules: h.rules.list(params.projectId) };
    });

    router.register(permissionsAddRuleMethod, 'M12', (params) => {
      const { h } = this.requireHandles();
      const rule = h.rules.add({
        projectId: params.projectId,
        riskTier: params.riskTier,
        toolName: params.toolName,
        pattern: params.pattern,
        effect: params.effect,
      });
      return { rule };
    });

    router.register(permissionsRemoveRuleMethod, 'M12', (params) => {
      const { h } = this.requireHandles();
      if (!h.rules.delete(params.id)) {
        throw new CoreError('NOT_FOUND', `Permission rule not found: ${params.id}`);
      }
      return { ok: true as const };
    });

    router.register(permissionsListAuditMethod, 'M12', (params) => {
      const { h } = this.requireHandles();
      return h.audit.query({
        limit: params.limit ?? 200,
        offset: params.offset ?? 0,
        decision: params.decision,
        query: params.query,
      });
    });

    router.register(permissionsTestFakeToolMethod, 'M12', (params) => {
      const { h } = this.requireHandles();
      const toolName = params.toolName ?? `Fake_${params.riskTier}`;
      const decision = h.guard.check({
        toolName,
        riskTier: params.riskTier,
        target: params.target,
        projectId: params.projectId ?? null,
        env: params.env ?? 'direct',
        tainted: params.tainted ?? false,
        source: params.source ?? 'agent',
        targetOutsideProject: params.targetOutsideProject ?? false,
      });

      let approvalId: string | null = null;
      if (decision.decision === 'ask') {
        const approval = this.createApproval({
          kind: 'permission',
          projectId: params.projectId ?? null,
          toolName,
          riskTier: decision.effectiveRiskTier,
          target: params.target,
          inputSummary: `${toolName}: ${params.target}`,
          rulePattern: decision.suggestedPattern,
        });
        approvalId = approval.id;
      }

      return {
        decision: decision.decision,
        effectiveRiskTier: decision.effectiveRiskTier,
        reason: decision.reason,
        matchedRuleId: decision.matchedRuleId,
        approvalId,
      };
    });

    router.register(approvalsListMethod, 'M12', (params) => {
      const { h } = this.requireHandles();
      return { approvals: h.approvals.list(params.status ?? 'pending') };
    });

    router.register(approvalsAnswerMethod, 'M12', (params) => {
      const { h, bus: activeBus } = this.requireHandles();
      const cleanNote = params.note ? h.redactor.redactString(params.note) : null;
      const approval = h.approvals.answer(params.id, params.decision, cleanNote);

      let createdRule: PermissionRuleRecord | null = null;
      if (params.decision === 'allow_always') {
        const rulePattern = (params.pattern ?? approval.rulePattern ?? approval.target).trim();
        createdRule = h.rules.add({
          projectId: approval.projectId,
          riskTier: approval.riskTier,
          toolName: approval.toolName,
          pattern: rulePattern,
          effect: 'allow',
        });
      }

      // Record user answer in audit log as well.
      h.audit.record({
        projectId: approval.projectId,
        runId: approval.runId,
        source: 'user',
        toolName: approval.toolName,
        riskTier: approval.riskTier,
        target: approval.target,
        inputSummary: cleanNote ? `note: ${cleanNote}` : `answered: ${params.decision}`,
        decision: params.decision,
        matchedRuleId: createdRule?.id ?? null,
        reason:
          params.decision === 'allow_always'
            ? `User saved always-allow rule (${createdRule?.pattern})`
            : `User answered ${params.decision}`,
        tainted: false,
      });

      activeBus.publish('approvals', 'answered', { approval, createdRule });

      const listeners = this.waiters.get(approval.id);
      if (listeners) {
        this.waiters.delete(approval.id);
        for (const cb of listeners) {
          cb(approval);
        }
      }

      return { approval, createdRule };
    });
  }

  async stop(): Promise<void> {
    this.waiters.clear();
  }
}
