import type { ScopeSetting } from '@athanga/shared';
import type { ProjectsLookupRepo } from '../db/repositories.js';
import type { ProjectConfigLoader } from './project-config.js';
import type { ScopeRulesRepo } from './repository.js';
import type {
  ResolvedToolScope,
  ScopeItemRef,
  ScopeLevel,
  ScopeResolveInput,
  ScopeResolveResult,
  ScopeRuleRecord,
  ScopeTargetKind,
} from './types.js';

export function isRunnableItem(item: ScopeItemRef): boolean {
  return item.source !== 'builtin' || item.risk !== 'read';
}

interface CandidateMatch {
  setting: ScopeSetting;
  reason: string;
}

/**
 * Single Scope Resolver (`M11`, WP-12).
 * Level precedence (low → high): `global` → `mode` → `project` (config.json < DB) → `agent` → `thread`.
 * Target specificity within the same level (low → high): `plugin` < `server` < `tool` (tool wins).
 * Global `block` ALWAYS wins over every lower level, tool override, and agent list.
 * Rules referencing items not in the supplied list are ignored safely.
 */
export class ScopeResolver {
  private readonly rules: ScopeRulesRepo;
  private readonly projects: ProjectsLookupRepo;
  private readonly configLoader: ProjectConfigLoader;

  constructor(deps: {
    rules: ScopeRulesRepo;
    projects: ProjectsLookupRepo;
    configLoader: ProjectConfigLoader;
  }) {
    this.rules = deps.rules;
    this.projects = deps.projects;
    this.configLoader = deps.configLoader;
  }

  resolve(input: ScopeResolveInput, items: readonly ScopeItemRef[]): ScopeResolveResult {
    const allRules = this.rules.list();
    const warnings: string[] = [];

    // Load project config.json (if thread/run belongs to a known project).
    let fileScopes: Record<string, ScopeSetting> | null = null;
    let projectTrusted = false;
    if (input.projectId) {
      const project = this.projects.getById(input.projectId);
      if (project) {
        projectTrusted = project.trust === 'trusted';
        try {
          const loaded = this.configLoader.load(project.path);
          warnings.push(...loaded.warnings);
          fileScopes = loaded.config?.scopes ?? null;
        } catch (err) {
          warnings.push(
            `.athanga/config.json could not be loaded: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }
    }

    const allowedSet = input.agentAllowedTools ? new Set(input.agentAllowedTools) : null;
    const tools: ResolvedToolScope[] = [];
    const enabledNames: string[] = [];
    const reasons: Record<string, string> = {};

    for (const item of items) {
      const resolved = this.resolveOne(
        item,
        input,
        allRules,
        fileScopes,
        projectTrusted,
        allowedSet,
        warnings,
      );
      tools.push(resolved);
      reasons[item.name] = resolved.reason;
      if (resolved.enabled) {
        enabledNames.push(item.name);
      }
    }

    return { tools, enabledNames, reasons, warnings };
  }

  private resolveOne(
    item: ScopeItemRef,
    input: ScopeResolveInput,
    allRules: readonly ScopeRuleRecord[],
    fileScopes: Record<string, ScopeSetting> | null,
    projectTrusted: boolean,
    allowedSet: ReadonlySet<string> | null,
    warnings: string[],
  ): ResolvedToolScope {
    const targets: Array<{ kind: ScopeTargetKind; id: string }> = [];
    // Order: least specific -> most specific (plugin < server < tool).
    if (item.parentPluginId) targets.push({ kind: 'plugin', id: item.parentPluginId });
    if (item.parentServerId) targets.push({ kind: 'server', id: item.parentServerId });
    targets.push({ kind: 'tool', id: item.name });

    const findRuleAt = (level: ScopeLevel, scopeId: string, kind: ScopeTargetKind, id: string) =>
      allRules.find(
        (r) =>
          r.level === level && r.scopeId === scopeId && r.targetKind === kind && r.targetId === id,
      );

    // 1. Global BLOCK always wins over every lower level and override.
    for (const t of targets) {
      const rule = findRuleAt('global', '', t.kind, t.id);
      if (rule?.setting === 'block') {
        return {
          name: item.name,
          source: item.source,
          risk: item.risk,
          enabled: false,
          reason: `off: blocked globally (${t.kind}:${t.id})`,
          ...(item.parentServerId ? { parentServerId: item.parentServerId } : {}),
          ...(item.parentPluginId ? { parentPluginId: item.parentPluginId } : {}),
        };
      }
    }

    let decided: CandidateMatch | null = null;

    const applyDbLevel = (level: ScopeLevel, scopeId: string, label: string) => {
      for (const t of targets) {
        const rule = findRuleAt(level, scopeId, t.kind, t.id);
        if (rule && (rule.setting === 'on' || rule.setting === 'off')) {
          decided = {
            setting: rule.setting,
            reason: `${rule.setting}: set by ${label}`,
          };
        }
      }
    };

    // Level 1: global
    applyDbLevel('global', '', 'global');

    // Level 2: mode (chat | ide | agent)
    applyDbLevel('mode', input.mode, `${input.mode} mode`);

    // Level 3a: project `.athanga/config.json` (beaten by DB rules at same level).
    if (fileScopes) {
      const fileKeys = [
        ...(item.parentPluginId ? [item.parentPluginId, `plugin:${item.parentPluginId}`] : []),
        ...(item.parentServerId ? [item.parentServerId, `server:${item.parentServerId}`] : []),
        item.name,
        `tool:${item.name}`,
      ];
      for (const fk of fileKeys) {
        const val = fileScopes[fk];
        if (!val || val === 'inherit') {
          continue;
        }
        // F-37: untrusted project file may only narrow (off), never turn on runnable items.
        if (val === 'on' && !projectTrusted && isRunnableItem(item)) {
          warnings.push(
            `Ignored "${fk}": "on" in untrusted project config.json (trust project first).`,
          );
          continue;
        }
        decided = {
          setting: val,
          reason: `${val}: set by project (config.json)`,
        };
      }
    }

    // Level 3b: project DB rules (beat `.athanga/config.json`).
    if (input.projectId) {
      applyDbLevel('project', input.projectId, 'project (db)');
    }

    // Level 4: agent
    if (input.agentId) {
      applyDbLevel('agent', input.agentId, 'agent');
    }

    // Level 5: thread (chat) — beats agent at lowest level.
    if (input.threadId) {
      applyDbLevel('thread', input.threadId, 'thread');
    }

    // Apply default when every level inherited/unset.
    let enabled: boolean;
    let reason: string;
    if (decided !== null) {
      const match = decided as CandidateMatch;
      enabled = match.setting === 'on';
      reason = match.reason;
    } else if (item.source === 'builtin') {
      enabled = true;
      reason = 'on: default for builtin';
    } else {
      enabled = false;
      reason = `off: default for ${item.source}`;
    }

    // F-22: agent `tools` allow-list can only narrow, never widen.
    if (enabled && allowedSet !== null && !allowedSet.has(item.name)) {
      enabled = false;
      reason = 'off: narrowed by agent tools list';
    }

    return {
      name: item.name,
      source: item.source,
      risk: item.risk,
      enabled,
      reason,
      ...(item.parentServerId ? { parentServerId: item.parentServerId } : {}),
      ...(item.parentPluginId ? { parentPluginId: item.parentPluginId } : {}),
    };
  }
}
