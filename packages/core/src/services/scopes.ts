import { z } from 'zod';
import type { ProjectsLookupRepo } from '../db/repositories.js';
import type { EventBus } from '../event-bus.js';
import { CoreError, defineMethod, type Router } from '../router.js';
import type { ProjectConfigLoader } from '../scopes/project-config.js';
import type { ScopeRulesRepo } from '../scopes/repository.js';
import type { ScopeResolver } from '../scopes/resolver.js';
import {
  scopeLevelSchema,
  scopeModeSchema,
  scopeRuleSettingSchema,
  scopeTargetKindSchema,
  type ScopeItemRef,
} from '../scopes/types.js';
import type { Service } from '../service.js';
import type { ToolRegistry } from '../tools/registry.js';

const scopeRuleSchema = z.strictObject({
  id: z.string(),
  level: scopeLevelSchema,
  scopeId: z.string(),
  targetKind: scopeTargetKindSchema,
  targetId: z.string(),
  setting: scopeRuleSettingSchema,
  updatedAt: z.string(),
});

export const scopesResolveMethod = defineMethod('scopes.resolve', {
  params: z.strictObject({
    mode: scopeModeSchema,
    projectId: z.string().nullable().optional(),
    agentId: z.string().nullable().optional(),
    threadId: z.string().nullable().optional(),
    agentAllowedTools: z.array(z.string()).nullable().optional(),
  }),
  result: z.strictObject({
    tools: z.array(
      z.strictObject({
        name: z.string(),
        source: z.enum(['builtin', 'mcp', 'plugin']),
        risk: z.enum(['read', 'write', 'execute', 'network']),
        enabled: z.boolean(),
        reason: z.string(),
        parentServerId: z.string().optional(),
        parentPluginId: z.string().optional(),
      }),
    ),
    enabledNames: z.array(z.string()),
    reasons: z.record(z.string(), z.string()),
    warnings: z.array(z.string()),
  }),
});

export const scopesListRulesMethod = defineMethod('scopes.listRules', {
  params: z.strictObject({
    level: scopeLevelSchema.optional(),
    scopeId: z.string().optional(),
  }),
  result: z.strictObject({ rules: z.array(scopeRuleSchema) }),
});

export const scopesSetRuleMethod = defineMethod('scopes.setRule', {
  params: z.strictObject({
    level: scopeLevelSchema,
    scopeId: z.string().optional(),
    targetKind: scopeTargetKindSchema,
    targetId: z.string().min(1),
    setting: scopeRuleSettingSchema,
  }),
  result: z.strictObject({ rule: scopeRuleSchema }),
});

export const scopesRemoveRuleMethod = defineMethod('scopes.removeRule', {
  params: z.strictObject({ id: z.string().min(1) }),
  result: z.strictObject({ ok: z.literal(true) }),
});

export const scopesLoadProjectConfigMethod = defineMethod('scopes.loadProjectConfig', {
  params: z.strictObject({
    // Never accept a raw filesystem path from the renderer (WP-12 Gate 1 #2).
    projectId: z.string().min(1),
  }),
  result: z.strictObject({
    config: z.unknown().nullable(),
    warnings: z.array(z.string()),
  }),
});

export interface ScopesServiceHandles {
  rules: ScopeRulesRepo;
  projects: ProjectsLookupRepo;
  configLoader: ProjectConfigLoader;
  resolver: ScopeResolver;
  registry: ToolRegistry;
}

/**
 * Exposes `scopes.*` RPC namespace (owner `M11`, WP-12).
 * AI tools have NO method to change scopes.
 */
export class ScopesService implements Service {
  readonly name = 'scopes';
  private handles: ScopesServiceHandles | null = null;

  attach(handles: ScopesServiceHandles): void {
    this.handles = handles;
  }

  private requireHandles(): ScopesServiceHandles {
    if (!this.handles) {
      throw new CoreError('ENV_UNAVAILABLE', 'Scopes service is not initialized yet');
    }
    return this.handles;
  }

  private getCurrentItems(registry: ToolRegistry): ScopeItemRef[] {
    return registry.list().map((info) => {
      const tool = registry.get(info.name);
      return {
        name: info.name,
        source: info.source,
        risk: info.risk,
        parentServerId: tool?.parentServerId,
        parentPluginId: tool?.parentPluginId,
      };
    });
  }

  register(router: Router, _bus: EventBus): void {
    router.register(scopesResolveMethod, 'M11', (params) => {
      const h = this.requireHandles();
      return h.resolver.resolve(params, this.getCurrentItems(h.registry));
    });

    router.register(scopesListRulesMethod, 'M11', (params) => ({
      rules: this.requireHandles().rules.list(params),
    }));

    router.register(scopesSetRuleMethod, 'M11', (params) => {
      const h = this.requireHandles();
      if (params.setting === 'block' && params.level !== 'global') {
        throw new CoreError('INVALID_PARAMS', '"block" is only allowed at the global level.');
      }

      // Gate 1 #3: enabling runnable items in an untrusted project requires trusting it first.
      if (params.level === 'project' && params.setting === 'on' && params.scopeId) {
        const project = h.projects.getById(params.scopeId);
        if (!project) {
          throw new CoreError('NOT_FOUND', `Project not found: ${params.scopeId}`);
        }
        if (project.trust !== 'trusted') {
          const matchedTool = h.registry.get(params.targetId);
          const isRunnableTarget =
            params.targetKind === 'server' ||
            params.targetKind === 'plugin' ||
            !matchedTool ||
            matchedTool.source !== 'builtin' ||
            matchedTool.risk !== 'read';
          if (isRunnableTarget) {
            throw new CoreError(
              'PERMISSION_DENIED',
              `Project "${project.name}" is untrusted. Trust the project first before enabling runnable items.`,
            );
          }
        }
      }

      const rule = h.rules.upsert(params);
      return { rule };
    });

    router.register(scopesRemoveRuleMethod, 'M11', (params) => {
      if (!this.requireHandles().rules.delete(params.id)) {
        throw new CoreError('NOT_FOUND', `Scope rule not found: ${params.id}`);
      }
      return { ok: true as const };
    });

    router.register(scopesLoadProjectConfigMethod, 'M11', (params) => {
      const h = this.requireHandles();
      const project = h.projects.getById(params.projectId);
      if (!project) {
        throw new CoreError('NOT_FOUND', `Project not found: ${params.projectId}`);
      }
      return h.configLoader.load(project.path);
    });
  }

  async stop(): Promise<void> {
    this.handles?.configLoader.dispose();
  }
}
