import type { ProjectConfigV1, ToolRisk, ToolSource } from '@athanga/shared';
import { z } from 'zod';

export const scopeLevelSchema = z.enum(['global', 'mode', 'project', 'agent', 'thread']);
export type ScopeLevel = z.infer<typeof scopeLevelSchema>;

export const scopeModeSchema = z.enum(['chat', 'ide', 'agent']);
export type ScopeMode = z.infer<typeof scopeModeSchema>;

export const scopeTargetKindSchema = z.enum(['tool', 'server', 'plugin']);
export type ScopeTargetKind = z.infer<typeof scopeTargetKindSchema>;

export const scopeRuleSettingSchema = z.enum(['on', 'off', 'inherit', 'block']);
export type ScopeRuleSetting = z.infer<typeof scopeRuleSettingSchema>;

export interface ScopeRuleRecord {
  id: string;
  level: ScopeLevel;
  scopeId: string;
  targetKind: ScopeTargetKind;
  targetId: string;
  setting: ScopeRuleSetting;
  updatedAt: string;
}

export interface ScopeItemRef {
  readonly name: string;
  readonly source: ToolSource;
  readonly risk: ToolRisk;
  readonly parentServerId?: string | undefined;
  readonly parentPluginId?: string | undefined;
}

export interface ScopeResolveInput {
  readonly mode: ScopeMode;
  readonly projectId?: string | null | undefined;
  readonly agentId?: string | null | undefined;
  readonly threadId?: string | null | undefined;
  /** Agent `tools` allow-list; can only narrow, never widen (F-22). */
  readonly agentAllowedTools?: readonly string[] | null | undefined;
}

export interface ResolvedToolScope {
  readonly name: string;
  readonly source: ToolSource;
  readonly risk: ToolRisk;
  readonly enabled: boolean;
  readonly reason: string;
  readonly parentServerId?: string | undefined;
  readonly parentPluginId?: string | undefined;
}

export interface ScopeResolveResult {
  readonly tools: ResolvedToolScope[];
  readonly enabledNames: string[];
  readonly reasons: Record<string, string>;
  readonly warnings: string[];
}

export interface ProjectConfigLoadResult {
  readonly config: ProjectConfigV1 | null;
  readonly warnings: string[];
}
