import type { Redactor } from '@athanga/shared';
import { isSecretFileName } from '../context/instructions.js';
import type { SettingsRepo } from '../db/repositories.js';
import { matchesRulePattern, splitShellCommand } from './command-parser.js';
import type { AuditLogRepo, PermissionRulesRepo } from './repositories.js';
import {
  DEFAULT_ALLOW_EVERYTHING,
  allowEverythingConfigSchema,
  type AllowEverythingConfig,
  type GuardDecision,
  type GuardRequest,
  type PermissionRuleRecord,
  type RiskTier,
} from './types.js';

export const ALLOW_EVERYTHING_SETTINGS_KEY = 'permissions.allowEverything';
export const acceptEditsSettingKey = (projectId: string) => `permissions.acceptEdits.${projectId}`;

const MAX_AUDIT_SUMMARY_LEN = 300;

function matchesTool(ruleTool: string, toolName: string): boolean {
  return ruleTool === '*' || ruleTool.toLowerCase() === toolName.toLowerCase();
}

function summarizeInput(redactor: Redactor, raw: string): string {
  const scrubbed = redactor.redactString(raw).replace(/\s+/g, ' ').trim();
  return scrubbed.length > MAX_AUDIT_SUMMARY_LEN
    ? `${scrubbed.slice(0, MAX_AUDIT_SUMMARY_LEN - 1)}…`
    : scrubbed;
}

function isRiskCoveredByAllowEverything(cfg: AllowEverythingConfig, tier: RiskTier): boolean {
  switch (tier) {
    case 'read':
      return true;
    case 'read_secret':
      return cfg.allowSecretFiles;
    case 'write':
      return cfg.scopeWrite;
    case 'execute':
      return cfg.scopeExecute;
    case 'network':
      return cfg.scopeNetwork;
    case 'mcp':
    case 'plugin':
      return cfg.scopeMcpPlugin;
  }
}

export interface PermissionGuardDeps {
  rules: PermissionRulesRepo;
  audit: AuditLogRepo;
  settings: SettingsRepo;
  redactor: Redactor;
  /** CR-010: optional trust lookup so allow-everything is never active on untrusted projects. */
  isProjectTrusted?: ((projectId: string) => boolean) | undefined;
}

/**
 * Single safety guard (`M12`, WP-09) called by every action across Athanga.
 * Rules live exclusively in `athanga.db`. Precedence: `deny > ask > allow`.
 * Logs EVERY decision (including `allow` and `source: 'user'`) into `audit_log`.
 */
export class PermissionGuard {
  private readonly rules: PermissionRulesRepo;
  private readonly audit: AuditLogRepo;
  private readonly settings: SettingsRepo;
  private readonly redactor: Redactor;
  private readonly isProjectTrusted: ((projectId: string) => boolean) | undefined;

  constructor(deps: PermissionGuardDeps) {
    this.rules = deps.rules;
    this.audit = deps.audit;
    this.settings = deps.settings;
    this.redactor = deps.redactor;
    this.isProjectTrusted = deps.isProjectTrusted;
  }

  getAllowEverything(projectId?: string | null): AllowEverythingConfig {
    if (projectId) {
      const projRaw = this.settings.get(`${ALLOW_EVERYTHING_SETTINGS_KEY}.${projectId}`);
      const projParsed = allowEverythingConfigSchema.safeParse(projRaw);
      if (projParsed.success) {
        return projParsed.data;
      }
      return { ...DEFAULT_ALLOW_EVERYTHING };
    }
    const raw = this.settings.get(ALLOW_EVERYTHING_SETTINGS_KEY);
    const parsed = allowEverythingConfigSchema.safeParse(raw);
    return parsed.success ? parsed.data : { ...DEFAULT_ALLOW_EVERYTHING };
  }

  setAllowEverything(
    next: AllowEverythingConfig,
    projectId?: string | null,
  ): AllowEverythingConfig {
    const validated = allowEverythingConfigSchema.parse(next);
    if (
      projectId &&
      (validated.directEnabled || validated.dockerEnabled) &&
      this.isProjectTrusted &&
      !this.isProjectTrusted(projectId)
    ) {
      throw new Error('Allow everything cannot be enabled on an untrusted project (CR-010).');
    }
    const key = projectId
      ? `${ALLOW_EVERYTHING_SETTINGS_KEY}.${projectId}`
      : ALLOW_EVERYTHING_SETTINGS_KEY;
    this.settings.set(key, validated);
    return validated;
  }

  isAcceptEditsEnabled(projectId: string | null | undefined): boolean {
    if (!projectId) return false;
    return this.settings.get(acceptEditsSettingKey(projectId)) === true;
  }

  setAcceptEdits(projectId: string, enabled: boolean): void {
    this.settings.set(acceptEditsSettingKey(projectId), enabled);
  }

  /** Evaluates a tool/action request, writes an `audit_log` row, and returns the decision. */
  check(req: GuardRequest): GuardDecision {
    const source = req.source ?? 'agent';
    const env = req.env ?? 'direct';
    const tainted = req.tainted === true;
    const projectId = req.projectId ?? null;
    const target = this.redactor.redactString(req.target);
    const summary = summarizeInput(this.redactor, req.inputSummary ?? req.target);

    const isSecretTarget =
      (req.riskTier === 'read' || req.riskTier === 'read_secret' || req.riskTier === 'write') &&
      isSecretFileName(req.target);
    const effectiveRiskTier: RiskTier =
      req.riskTier === 'read' && isSecretTarget ? 'read_secret' : req.riskTier;

    const result = this.evaluate({
      req,
      effectiveRiskTier,
      isSecretTarget,
      source,
      env,
      tainted,
      projectId,
    });

    this.audit.record({
      projectId,
      runId: req.runId ?? null,
      source,
      toolName: req.toolName,
      riskTier: effectiveRiskTier,
      target,
      inputSummary: summary,
      decision: result.decision,
      matchedRuleId: result.matchedRuleId,
      reason: result.reason,
      tainted,
    });

    return result;
  }

  private evaluate(ctx: {
    req: GuardRequest;
    effectiveRiskTier: RiskTier;
    isSecretTarget: boolean;
    source: 'agent' | 'chat' | 'user';
    env: 'direct' | 'docker';
    tainted: boolean;
    projectId: string | null;
  }): GuardDecision {
    const { req, effectiveRiskTier, isSecretTarget, source, env, tainted, projectId } = ctx;
    const suggestedPattern = req.target.trim();
    const applicableRules = this.rules
      .list(projectId)
      .filter((r) => r.riskTier === effectiveRiskTier && matchesTool(r.toolName, req.toolName));

    // Command-chain evaluation for execute tier.
    const isCommand = effectiveRiskTier === 'execute';
    const parsedCmd = isCommand ? splitShellCommand(req.target) : null;

    // 1. Explicit DENY rules ALWAYS win (even over source:'user', acceptEdits, and allowEverything).
    const denyMatch = this.findMatchingRule(
      applicableRules,
      'deny',
      req.target,
      isCommand,
      parsedCmd?.parts ?? null,
    );
    if (denyMatch) {
      return {
        decision: 'deny',
        effectiveRiskTier,
        reason: `Blocked by deny rule (${denyMatch.pattern})`,
        matchedRuleId: denyMatch.id,
        suggestedPattern,
      };
    }

    // 2. Direct user actions (F-24): skip prompt, already audit-logged above.
    if (source === 'user') {
      return {
        decision: 'allow',
        effectiveRiskTier,
        reason: 'Direct user action (no prompt required)',
        matchedRuleId: null,
        suggestedPattern,
      };
    }

    const allowEverything = this.getAllowEverything(projectId);
    const projectTrusted = !projectId || !this.isProjectTrusted || this.isProjectTrusted(projectId);
    // CR-010: Allow everything is NEVER active on untrusted projects.
    const envAllowAllOn =
      projectTrusted &&
      (env === 'docker' ? allowEverything.dockerEnabled : allowEverything.directEnabled);

    // 3. Explicit ASK rules beat allow rules and policy shortcuts.
    const askMatch = this.findMatchingRule(
      applicableRules,
      'ask',
      req.target,
      isCommand,
      parsedCmd?.parts ?? null,
    );
    if (askMatch) {
      return {
        decision: 'ask',
        effectiveRiskTier,
        reason: `Matched ask rule (${askMatch.pattern})`,
        matchedRuleId: askMatch.id,
        suggestedPattern,
      };
    }

    // 4. Ambiguous shell commands ALWAYS fail closed to `ask`.
    if (isCommand && parsedCmd?.ambiguous) {
      return {
        decision: 'ask',
        effectiveRiskTier,
        reason: `Command could not be parsed reliably (${parsedCmd.reason ?? 'ambiguous'})`,
        matchedRuleId: null,
        suggestedPattern,
      };
    }

    // 5. Taint rule (F-18 / CR-010): network actions ALWAYS ask again after untrusted content was read.
    if (tainted && effectiveRiskTier === 'network') {
      return {
        decision: 'ask',
        effectiveRiskTier,
        reason: 'Run read untrusted content; network actions must ask again (taint rule, CR-010).',
        matchedRuleId: null,
        suggestedPattern,
      };
    }

    // 6. Outside-project paths require explicit rule or allowEverything.allowOutsideProject.
    const outsideAllowedByPolicy = envAllowAllOn && allowEverything.allowOutsideProject;
    if (req.targetOutsideProject) {
      const explicitAllow = this.findFullAllowRule(
        applicableRules,
        req.target,
        isCommand,
        parsedCmd?.parts ?? null,
      );
      if (explicitAllow) {
        return {
          decision: 'allow',
          effectiveRiskTier,
          reason: `Allowed by rule (${explicitAllow.pattern})`,
          matchedRuleId: explicitAllow.id,
          suggestedPattern,
        };
      }
      if (!outsideAllowedByPolicy) {
        return {
          decision: 'ask',
          effectiveRiskTier,
          reason: 'Target path is outside the project root.',
          matchedRuleId: null,
          suggestedPattern,
        };
      }
    }

    // 7. Secret files (read or write) require explicit rule or allowEverything.allowSecretFiles.
    if (isSecretTarget || effectiveRiskTier === 'read_secret') {
      const explicitAllow = this.findFullAllowRule(
        applicableRules,
        req.target,
        isCommand,
        parsedCmd?.parts ?? null,
      );
      if (explicitAllow) {
        return {
          decision: 'allow',
          effectiveRiskTier,
          reason: `Allowed by explicit secret-file rule (${explicitAllow.pattern})`,
          matchedRuleId: explicitAllow.id,
          suggestedPattern,
        };
      }
      if (!(envAllowAllOn && allowEverything.allowSecretFiles)) {
        return {
          decision: 'ask',
          effectiveRiskTier,
          reason: 'Secret files require approval before access.',
          matchedRuleId: null,
          suggestedPattern,
        };
      }
    }

    // 8. Explicit ALLOW rule (for commands: EVERY split part must match an allow rule!).
    const allowMatch = this.findFullAllowRule(
      applicableRules,
      req.target,
      isCommand,
      parsedCmd?.parts ?? null,
    );
    if (allowMatch) {
      return {
        decision: 'allow',
        effectiveRiskTier,
        reason: `Allowed by rule (${allowMatch.pattern})`,
        matchedRuleId: allowMatch.id,
        suggestedPattern: parsedCmd?.parts[0] ?? suggestedPattern,
      };
    }

    // 9. Per-project accept-edits mode (allows in-project non-secret writes only).
    if (
      effectiveRiskTier === 'write' &&
      !isSecretTarget &&
      !req.targetOutsideProject &&
      this.isAcceptEditsEnabled(projectId)
    ) {
      return {
        decision: 'allow',
        effectiveRiskTier,
        reason: 'Allowed by project accept-edits mode',
        matchedRuleId: null,
        suggestedPattern,
      };
    }

    // 10. Allow-everything policy (CR-008): checks active environment + granular reach flags.
    if (envAllowAllOn && isRiskCoveredByAllowEverything(allowEverything, effectiveRiskTier)) {
      return {
        decision: 'allow',
        effectiveRiskTier,
        reason: `Allowed by Settings allow-everything policy (${env})`,
        matchedRuleId: null,
        suggestedPattern,
      };
    }

    // 11. Risk-tier defaults.
    if (effectiveRiskTier === 'read' && !isSecretTarget && !req.targetOutsideProject) {
      return {
        decision: 'allow',
        effectiveRiskTier,
        reason: 'Default: reading inside the project is allowed',
        matchedRuleId: null,
        suggestedPattern,
      };
    }

    return {
      decision: 'ask',
      effectiveRiskTier,
      reason: `Default for "${effectiveRiskTier}" requires approval`,
      matchedRuleId: null,
      suggestedPattern: parsedCmd?.parts[0] ?? suggestedPattern,
    };
  }

  private findMatchingRule(
    rules: readonly PermissionRuleRecord[],
    effect: 'deny' | 'ask',
    target: string,
    isCommand: boolean,
    cmdParts: readonly string[] | null,
  ): PermissionRuleRecord | null {
    const filtered = rules.filter((r) => r.effect === effect);
    for (const rule of filtered) {
      if (isCommand && cmdParts && cmdParts.length > 0) {
        if (cmdParts.some((part) => matchesRulePattern(rule.pattern, part, true))) {
          return rule;
        }
      } else if (matchesRulePattern(rule.pattern, target, isCommand)) {
        return rule;
      }
    }
    return null;
  }

  private findFullAllowRule(
    rules: readonly PermissionRuleRecord[],
    target: string,
    isCommand: boolean,
    cmdParts: readonly string[] | null,
  ): PermissionRuleRecord | null {
    const allowRules = rules.filter((r) => r.effect === 'allow');
    if (allowRules.length === 0) return null;

    if (isCommand && cmdParts && cmdParts.length > 0) {
      let firstMatched: PermissionRuleRecord | null = null;
      for (const part of cmdParts) {
        const hit = allowRules.find((r) => matchesRulePattern(r.pattern, part, true));
        if (!hit) {
          return null;
        }
        firstMatched ??= hit;
      }
      return firstMatched;
    }

    return allowRules.find((r) => matchesRulePattern(r.pattern, target, isCommand)) ?? null;
  }
}
