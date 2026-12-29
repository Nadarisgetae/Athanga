import { z } from 'zod';
import type { EventBus } from '../event-bus.js';
import type { McpManager } from '../mcp/manager.js';
import {
  mcpServerConfigSchema,
  mcpServerStateSchema,
  mcpTransportKindSchema,
} from '../mcp/types.js';
import { CoreError, defineMethod, type Router } from '../router.js';
import type { Service } from '../service.js';

const mcpServerViewSchema = z.strictObject({
  id: z.string(),
  name: z.string(),
  source: z.string(),
  transport: mcpTransportKindSchema,
  config: mcpServerConfigSchema,
  fingerprint: z.string(),
  approvedFingerprint: z.string().nullable(),
  approved: z.boolean(),
  approvalLabel: z.string(),
  warnings: z.array(z.string()),
  state: mcpServerStateSchema,
  cachedTools: z.array(z.unknown()),
  lastError: z.string().nullable(),
  stderrTail: z.string().nullable(),
  allowLoopbackHttp: z.boolean(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

export const mcpListMethod = defineMethod('mcp.list', {
  params: z.strictObject({}),
  result: z.strictObject({ servers: z.array(mcpServerViewSchema) }),
});

export const mcpAddMethod = defineMethod('mcp.add', {
  params: z.strictObject({
    name: z.string().min(1).max(100),
    source: z.string().min(1).optional(),
    transport: mcpTransportKindSchema,
    config: mcpServerConfigSchema,
    allowLoopbackHttp: z.boolean().optional(),
  }),
  result: z.strictObject({ server: mcpServerViewSchema }),
});

export const mcpRemoveMethod = defineMethod('mcp.remove', {
  params: z.strictObject({ id: z.string().min(1) }),
  result: z.strictObject({ ok: z.literal(true) }),
});

export const mcpApproveMethod = defineMethod('mcp.approve', {
  params: z.strictObject({
    id: z.string().min(1),
    /** Must match the exact fingerprint shown to the user (WP-13 Condition #4). */
    fingerprint: z.string().min(1),
  }),
  result: z.strictObject({ server: mcpServerViewSchema }),
});

export const mcpStartMethod = defineMethod('mcp.start', {
  params: z.strictObject({ id: z.string().min(1) }),
  result: z.strictObject({ server: mcpServerViewSchema }),
});

export const mcpStopMethod = defineMethod('mcp.stop', {
  params: z.strictObject({ id: z.string().min(1) }),
  result: z.strictObject({ ok: z.literal(true) }),
});

export const mcpLoadProjectConfigMethod = defineMethod('mcp.loadProjectConfig', {
  params: z.strictObject({
    /** Never accepts a raw path from the renderer (WP-13 Condition #7). */
    projectId: z.string().min(1),
  }),
  result: z.strictObject({
    servers: z.array(mcpServerViewSchema),
    warnings: z.array(z.string()),
  }),
});

/** Exposes `mcp.*` RPC namespace (owner `M9`, WP-13). */
export class McpService implements Service {
  readonly name = 'mcp';
  private manager: McpManager | null = null;

  attach(manager: McpManager): void {
    this.manager = manager;
  }

  private requireManager(): McpManager {
    if (!this.manager) {
      throw new CoreError('ENV_UNAVAILABLE', 'MCP manager is not initialized yet');
    }
    return this.manager;
  }

  register(router: Router, _bus: EventBus): void {
    router.register(mcpListMethod, 'M9', () => ({
      servers: this.requireManager().list(),
    }));

    router.register(mcpAddMethod, 'M9', (params) => ({
      server: this.requireManager().add(params),
    }));

    router.register(mcpRemoveMethod, 'M9', async (params) => {
      if (!(await this.requireManager().remove(params.id))) {
        throw new CoreError('NOT_FOUND', `MCP server not found: ${params.id}`);
      }
      return { ok: true as const };
    });

    router.register(mcpApproveMethod, 'M9', (params) => ({
      server: this.requireManager().approve(params.id, params.fingerprint),
    }));

    router.register(mcpStartMethod, 'M9', async (params) => ({
      server: await this.requireManager().start(params.id),
    }));

    router.register(mcpStopMethod, 'M9', async (params) => {
      await this.requireManager().stop(params.id);
      return { ok: true as const };
    });

    router.register(mcpLoadProjectConfigMethod, 'M9', (params) =>
      this.requireManager().loadProjectConfig(params.projectId),
    );
  }

  async stop(): Promise<void> {
    await this.manager?.stopAll();
  }
}
