import { z } from 'zod';
import type { EventBus } from '../event-bus.js';
import type { PluginManager } from '../plugins/manager.js';
import {
  pluginInspectSourceSchema,
  pluginInstallStatusSchema,
  pluginSourceKindSchema,
  pluginVersionSourceSchema,
  unsupportedPartKindSchema,
} from '../plugins/types.js';
import { CoreError, defineMethod, type Router } from '../router.js';
import type { Service } from '../service.js';

const skillMetaSchema = z.strictObject({
  name: z.string(),
  description: z.string(),
  relPath: z.string(),
  ignoredAllowedTools: z.array(z.string()),
  model: z.string().optional(),
});

const commandMetaSchema = z.strictObject({
  name: z.string(),
  description: z.string(),
  relPath: z.string(),
  hasShellSyntax: z.boolean(),
  shellMatches: z.array(z.string()),
});

const unsupportedPartSchema = z.strictObject({
  kind: unsupportedPartKindSchema,
  detail: z.string(),
});

const pluginPublicViewSchema = z.strictObject({
  id: z.string(),
  name: z.string(),
  displayName: z.string().nullable(),
  version: z.string(),
  versionSource: pluginVersionSourceSchema,
  description: z.string(),
  contentHash: z.string(),
  approvedHash: z.string().nullable(),
  installPath: z.string(),
  sourceKind: pluginSourceKindSchema,
  sourceLabel: z.string(),
  manifest: z.record(z.string(), z.unknown()),
  skills: z.array(skillMetaSchema),
  commands: z.array(commandMetaSchema),
  agentFiles: z.array(z.string()),
  mcpServerIds: z.array(z.string()),
  unsupportedParts: z.array(unsupportedPartSchema),
  warnings: z.array(z.string()),
  status: pluginInstallStatusSchema,
  lastError: z.string().nullable(),
  installedAt: z.string(),
  updatedAt: z.string(),
  approved: z.boolean(),
  enabledGlobally: z.boolean(),
  effectiveEnabled: z.boolean(),
});

const scopeCtxSchema = {
  projectId: z.string().min(1).nullable().optional(),
  mode: z.enum(['chat', 'ide', 'agent']).optional(),
  threadId: z.string().min(1).nullable().optional(),
  agentId: z.string().min(1).nullable().optional(),
};

export const pluginsInspectMethod = defineMethod('plugins.inspect', {
  params: z.strictObject({
    source: pluginInspectSourceSchema,
  }),
  result: z.strictObject({
    stagingId: z.string(),
    contentHash: z.string(),
    name: z.string(),
    displayName: z.string().nullable(),
    version: z.string(),
    versionSource: pluginVersionSourceSchema,
    description: z.string(),
    replacesExisting: z.boolean(),
    existingVersion: z.string().nullable(),
    skills: z.array(skillMetaSchema),
    commands: z.array(commandMetaSchema),
    mcpServers: z.array(
      z.strictObject({
        name: z.string(),
        transport: z.enum(['stdio', 'http', 'sse']),
        command: z.string().optional(),
        args: z.array(z.string()).optional(),
        cwd: z.string().optional(),
        url: z.string().optional(),
        envKeys: z.array(z.string()),
        sourceFile: z.enum(['.mcp.json', 'plugin.json']),
        warnings: z.array(z.string()),
      }),
    ),
    agentFiles: z.array(z.string()),
    unsupportedParts: z.array(unsupportedPartSchema),
    warnings: z.array(z.string()),
    skippedCounts: z.strictObject({
      git: z.number(),
      nodeModules: z.number(),
    }),
  }),
});

export const pluginsInstallMethod = defineMethod('plugins.install', {
  params: z.strictObject({
    stagingId: z.string().min(1),
    expectedHash: z.string().min(1),
  }),
  result: z.strictObject({ plugin: pluginPublicViewSchema }),
});

export const pluginsDiscardStagingMethod = defineMethod('plugins.discardStaging', {
  params: z.strictObject({ stagingId: z.string().min(1) }),
  result: z.strictObject({ ok: z.literal(true) }),
});

export const pluginsListMethod = defineMethod('plugins.list', {
  params: z.strictObject(scopeCtxSchema),
  result: z.strictObject({ plugins: z.array(pluginPublicViewSchema) }),
});

export const pluginsGetMethod = defineMethod('plugins.get', {
  params: z.strictObject({
    id: z.string().min(1),
    ...scopeCtxSchema,
  }),
  result: z.strictObject({ plugin: pluginPublicViewSchema.nullable() }),
});

export const pluginsRemoveMethod = defineMethod('plugins.remove', {
  params: z.strictObject({ id: z.string().min(1) }),
  result: z.strictObject({ ok: z.boolean() }),
});

export const pluginsSetEnabledMethod = defineMethod('plugins.setEnabled', {
  params: z.strictObject({
    id: z.string().min(1),
    enabled: z.boolean(),
    projectId: z.string().min(1).nullable().optional(),
  }),
  result: z.strictObject({
    ok: z.literal(true),
    enabled: z.boolean(),
  }),
});

export const pluginsCommandsMethod = defineMethod('plugins.commands', {
  params: z.strictObject(scopeCtxSchema),
  result: z.strictObject({
    commands: z.array(
      z.strictObject({
        trigger: z.string(),
        namespacedTrigger: z.string(),
        pluginId: z.string(),
        pluginName: z.string(),
        name: z.string(),
        description: z.string(),
        hasShellSyntax: z.boolean(),
        shadowedByBuiltin: z.boolean(),
        ambiguousWith: z.array(z.string()),
      }),
    ),
  }),
});

export const pluginsExpandCommandMethod = defineMethod('plugins.expandCommand', {
  params: z.strictObject({
    trigger: z.string().min(1),
    argsText: z.string().max(100_000).optional(),
    ...scopeCtxSchema,
  }),
  result: z.strictObject({
    text: z.string(),
    pluginId: z.string(),
    commandName: z.string(),
    hasShellSyntax: z.boolean(),
    warnings: z.array(z.string()),
  }),
});

/** Exposes the `plugins.*` RPC namespace (owner `M10`, WP-14). */
export class PluginsService implements Service {
  readonly name = 'plugins';
  private manager: PluginManager | null = null;

  attach(manager: PluginManager): void {
    this.manager = manager;
  }

  private requireManager(): PluginManager {
    if (!this.manager) {
      throw new CoreError('INVALID_PARAMS', 'Plugin host is not initialized.');
    }
    return this.manager;
  }

  register(router: Router, _bus: EventBus): void {
    router.register(pluginsInspectMethod, 'M10', ({ source }) =>
      this.requireManager().inspect(source),
    );
    router.register(pluginsInstallMethod, 'M10', async ({ stagingId, expectedHash }) => ({
      plugin: await this.requireManager().install(stagingId, expectedHash),
    }));
    router.register(pluginsDiscardStagingMethod, 'M10', ({ stagingId }) => {
      this.requireManager().discardStaging(stagingId);
      return { ok: true as const };
    });
    router.register(pluginsListMethod, 'M10', (params) => ({
      plugins: this.requireManager().list(params),
    }));
    router.register(pluginsGetMethod, 'M10', ({ id, ...ctx }) => ({
      plugin: this.requireManager().get(id, ctx),
    }));
    router.register(pluginsRemoveMethod, 'M10', async ({ id }) => ({
      ok: await this.requireManager().remove(id),
    }));
    router.register(pluginsSetEnabledMethod, 'M10', ({ id, enabled, projectId }) =>
      this.requireManager().setEnabled(id, enabled, projectId),
    );
    router.register(pluginsCommandsMethod, 'M10', (params) => ({
      commands: this.requireManager().listCommands(params),
    }));
    router.register(pluginsExpandCommandMethod, 'M10', ({ trigger, argsText, ...ctx }) =>
      this.requireManager().expandCommand(trigger, argsText ?? '', ctx),
    );
  }

  async stop(): Promise<void> {
    this.manager?.dispose();
    this.manager = null;
  }
}
