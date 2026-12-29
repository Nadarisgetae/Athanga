import { z } from 'zod';
import type { McpServerConfig, McpTransportKind } from '../mcp/types.js';

export const MAX_PLUGIN_FILES = 200;
export const MAX_PLUGIN_TOTAL_BYTES = 10 * 1024 * 1024;
export const MAX_PLUGIN_FILE_BYTES = 1024 * 1024;
export const MAX_PLUGIN_DEPTH = 10;
export const MAX_PLUGIN_MANIFEST_BYTES = 64 * 1024;
export const MAX_PLUGIN_MARKDOWN_BYTES = 256 * 1024;
export const MAX_PLUGIN_FRONTMATTER_BYTES = 16 * 1024;
export const MAX_PLUGIN_SKILLS_PER_PLUGIN = 64;
export const MAX_PLUGIN_SKILL_NAME_LEN = 64;
export const MAX_PLUGIN_SKILL_DESC_LEN = 240;
export const MAX_PLUGIN_SKILL_CATALOG_TOKENS = 1_000;
export const MAX_YAML_ALIAS_COUNT = 25;

export const RESERVED_APP_COMMANDS: readonly string[] = [
  'help',
  'clear',
  'new',
  'model',
  'status',
  'plugin',
  'settings',
];

const relativePluginPathSchema = z
  .string()
  .min(2)
  .max(300)
  .refine(
    (p) => p.startsWith('./') && !p.includes('..') && !p.includes('\\') && !p.includes('\0'),
    'Custom paths in plugin.json must start with "./" and stay inside the plugin directory.',
  );

const pathOrPathsSchema = z.union([relativePluginPathSchema, z.array(relativePluginPathSchema)]);

export const pluginManifestSchema = z.object({
  name: z
    .string()
    .min(1)
    .max(64)
    .regex(
      /^[a-z0-9][a-z0-9_-]*$/,
      'Plugin name must be lowercase kebab/snake-case starting with a letter or digit.',
    )
    .refine(
      (n) => !n.startsWith('claude-'),
      'Plugin name cannot start with the reserved prefix "claude-".',
    ),
  displayName: z.string().min(1).max(120).optional(),
  version: z.string().min(1).max(64).optional(),
  description: z.string().max(1_000).optional(),
  author: z
    .union([
      z.string().max(200),
      z.object({
        name: z.string().max(200).optional(),
        email: z.string().max(200).optional(),
        url: z.string().max(400).optional(),
      }),
    ])
    .optional(),
  homepage: z.string().max(400).optional(),
  repository: z.union([z.string().max(400), z.object({ url: z.string().max(400) })]).optional(),
  license: z.string().max(100).optional(),
  skills: pathOrPathsSchema.optional(),
  commands: pathOrPathsSchema.optional(),
  agents: pathOrPathsSchema.optional(),
  hooks: z.union([relativePluginPathSchema, z.record(z.string(), z.unknown())]).optional(),
  mcpServers: z.union([relativePluginPathSchema, z.record(z.string(), z.unknown())]).optional(),
  lspServers: z.unknown().optional(),
  monitors: z.unknown().optional(),
  userConfig: z.unknown().optional(),
});

export type PluginManifest = z.infer<typeof pluginManifestSchema>;

export const pluginVersionSourceSchema = z.enum(['manifest', 'content_hash']);
export type PluginVersionSource = z.infer<typeof pluginVersionSourceSchema>;

export const pluginSourceKindSchema = z.enum(['grant', 'project']);
export type PluginSourceKind = z.infer<typeof pluginSourceKindSchema>;

export const pluginInstallStatusSchema = z.enum(['installed', 'broken']);
export type PluginInstallStatus = z.infer<typeof pluginInstallStatusSchema>;

export const unsupportedPartKindSchema = z.enum([
  'hooks',
  'agents',
  'lspServers',
  'monitors',
  'userConfig',
  'other',
]);
export type UnsupportedPartKind = z.infer<typeof unsupportedPartKindSchema>;

export interface PluginUnsupportedPart {
  kind: UnsupportedPartKind;
  detail: string;
}

export interface PluginSkillMeta {
  name: string;
  description: string;
  relPath: string;
  ignoredAllowedTools: string[];
  model?: string | undefined;
}

export interface PluginCommandMeta {
  name: string;
  description: string;
  relPath: string;
  hasShellSyntax: boolean;
  shellMatches: string[];
}

export interface PluginMcpServerSpec {
  name: string;
  transport: McpTransportKind;
  config: McpServerConfig;
  sourceFile: '.mcp.json' | 'plugin.json';
}

export interface PluginSkippedCounts {
  git: number;
  nodeModules: number;
}

export interface PluginInstallRecord {
  id: string;
  name: string;
  displayName: string | null;
  version: string;
  versionSource: PluginVersionSource;
  description: string;
  contentHash: string;
  approvedHash: string | null;
  installPath: string;
  sourceKind: PluginSourceKind;
  sourceLabel: string;
  manifest: Record<string, unknown>;
  skills: PluginSkillMeta[];
  commands: PluginCommandMeta[];
  agentFiles: string[];
  mcpServerIds: string[];
  unsupportedParts: PluginUnsupportedPart[];
  warnings: string[];
  status: PluginInstallStatus;
  lastError: string | null;
  installedAt: string;
  updatedAt: string;
}

export interface PluginPublicView extends PluginInstallRecord {
  approved: boolean;
  enabledGlobally: boolean;
  effectiveEnabled: boolean;
}

export interface PluginInspectPreview {
  stagingId: string;
  contentHash: string;
  name: string;
  displayName: string | null;
  version: string;
  versionSource: PluginVersionSource;
  description: string;
  replacesExisting: boolean;
  existingVersion: string | null;
  skills: PluginSkillMeta[];
  commands: PluginCommandMeta[];
  mcpServers: Array<{
    name: string;
    transport: McpTransportKind;
    command?: string | undefined;
    args?: string[] | undefined;
    cwd?: string | undefined;
    url?: string | undefined;
    envKeys: string[];
    sourceFile: '.mcp.json' | 'plugin.json';
    warnings: string[];
  }>;
  agentFiles: string[];
  unsupportedParts: PluginUnsupportedPart[];
  warnings: string[];
  skippedCounts: PluginSkippedCounts;
}

export interface PluginCommandView {
  trigger: string;
  namespacedTrigger: string;
  pluginId: string;
  pluginName: string;
  name: string;
  description: string;
  hasShellSyntax: boolean;
  shadowedByBuiltin: boolean;
  ambiguousWith: string[];
}

export const pluginInspectSourceSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('grant'),
    path: z.string().min(1),
  }),
  z.strictObject({
    kind: z.literal('project'),
    projectId: z.string().min(1),
    subpath: z.string().min(1).optional(),
  }),
]);
export type PluginInspectSource = z.infer<typeof pluginInspectSourceSchema>;
