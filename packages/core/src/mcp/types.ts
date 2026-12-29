import type { JsonSchemaObject } from '@athanga/shared';
import { z } from 'zod';

export const mcpTransportKindSchema = z.enum(['stdio', 'http', 'sse']);
export type McpTransportKind = z.infer<typeof mcpTransportKindSchema>;

export const mcpServerStateSchema = z.enum([
  'stopped',
  'starting',
  'ready',
  'needs_login',
  'failed',
  'unapproved',
]);
export type McpServerState = z.infer<typeof mcpServerStateSchema>;

export const mcpServerConfigSchema = z.strictObject({
  command: z.string().min(1).optional(),
  args: z.array(z.string()).optional(),
  cwd: z.string().min(1).optional(),
  env: z.record(z.string().min(1), z.string()).optional(),
  url: z.string().min(1).optional(),
  headers: z.record(z.string().min(1), z.string()).optional(),
});
export type McpServerConfig = z.infer<typeof mcpServerConfigSchema>;

export const mcpJsonFileSchema = z.object({
  mcpServers: z.record(z.string().min(1), z.record(z.string(), z.unknown())),
});

export interface McpCachedTool {
  readonly rawName: string;
  readonly sanitizedName: string;
  readonly description: string;
  readonly inputSchema: JsonSchemaObject;
}

export interface McpServerRecord {
  id: string;
  name: string;
  /** `'global'` or project ID. */
  source: string;
  transport: McpTransportKind;
  config: McpServerConfig;
  fingerprint: string;
  approvedFingerprint: string | null;
  state: McpServerState;
  cachedTools: McpCachedTool[];
  lastError: string | null;
  stderrTail: string | null;
  allowLoopbackHttp: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface McpServerPublicView extends McpServerRecord {
  readonly approved: boolean;
  readonly approvalLabel: string;
  readonly warnings: string[];
}
