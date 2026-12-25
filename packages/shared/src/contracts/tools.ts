import { z } from 'zod';

export const toolRiskSchema = z.enum(['read', 'write', 'execute', 'network']);
export type ToolRisk = z.infer<typeof toolRiskSchema>;

export const toolSourceSchema = z.enum(['builtin', 'mcp', 'plugin']);
export type ToolSource = z.infer<typeof toolSourceSchema>;

/** Tool inputs always use JSON Schema (F-17). */
export const jsonSchemaSchema = z
  .object({
    type: z.literal('object'),
    properties: z.record(z.string(), z.unknown()).optional(),
    required: z.array(z.string()).optional(),
  })
  .loose();

export type JsonSchemaObject = z.infer<typeof jsonSchemaSchema>;

export const toolDefinitionSchema = z.strictObject({
  name: z.string().min(1),
  description: z.string(),
  inputSchema: jsonSchemaSchema,
  risk: toolRiskSchema,
  source: toolSourceSchema,
});

export type ToolDefinition = z.infer<typeof toolDefinitionSchema>;

/** Every tool result declares whether its content is untrusted data (F-18). */
export const toolResultSchema = z.strictObject({
  ok: z.boolean(),
  content: z.string(),
  untrusted: z.boolean(),
  truncated: z.boolean().optional(),
});

export type ToolResult = z.infer<typeof toolResultSchema>;
