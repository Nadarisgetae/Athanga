import { toolDefinitionSchema, toolSourceSchema } from '@athanga/shared';
import { z } from 'zod';
import type { EventBus } from '../event-bus.js';
import { CoreError, defineMethod, type Router } from '../router.js';
import type { Service } from '../service.js';
import type { ToolRegistry } from '../tools/registry.js';

export const toolsListMethod = defineMethod('tools.list', {
  params: z.strictObject({
    source: toolSourceSchema.optional(),
  }),
  result: z.strictObject({
    tools: z.array(toolDefinitionSchema.extend({ enabled: z.boolean() })),
  }),
});

export const toolsSetEnabledMethod = defineMethod('tools.setEnabled', {
  params: z.strictObject({
    name: z.string().min(1),
    enabled: z.boolean(),
  }),
  result: z.strictObject({
    ok: z.literal(true),
    name: z.string(),
    enabled: z.boolean(),
  }),
});

/** Exposes `tools.list` and `tools.setEnabled` (owner `M8`, WP-11). */
export class ToolsService implements Service {
  readonly name = 'tools';
  private registry: ToolRegistry | null = null;

  attach(registry: ToolRegistry): void {
    this.registry = registry;
  }

  private requireRegistry(): ToolRegistry {
    if (!this.registry) {
      throw new CoreError('ENV_UNAVAILABLE', 'Tool registry is not initialized yet');
    }
    return this.registry;
  }

  register(router: Router, _bus: EventBus): void {
    router.register(toolsListMethod, 'M8', (params) => ({
      tools: this.requireRegistry().list(params.source),
    }));

    router.register(toolsSetEnabledMethod, 'M8', (params) => {
      const ok = this.requireRegistry().setEnabled(params.name, params.enabled);
      if (!ok) {
        throw new CoreError('NOT_FOUND', `Unknown tool: ${params.name}`);
      }
      return { ok: true as const, name: params.name, enabled: params.enabled };
    });
  }

  async stop(): Promise<void> {
    // Tools are aborted via their caller's AbortSignal / EnvManager.disposeAll().
  }
}
