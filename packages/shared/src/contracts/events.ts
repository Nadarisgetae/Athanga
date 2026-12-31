import { z } from 'zod';

/** Static event stream names (CR-004 removes `license`). */
export const STATIC_STREAM_NAMES = [
  'system',
  'agents',
  'approvals',
  'mcp',
  'plugins',
  'keys',
] as const;

export const STREAM_PREFIXES = ['thread:', 'run:', 'terminal:'] as const;

export const streamNameSchema = z.string().refine((value) => {
  if ((STATIC_STREAM_NAMES as readonly string[]).includes(value)) {
    return true;
  }
  return STREAM_PREFIXES.some((prefix) => value.startsWith(prefix) && value.length > prefix.length);
}, 'Unknown stream name');

export type StreamName = z.infer<typeof streamNameSchema>;

export const gatewayUsageSchema = z.strictObject({
  inputTokens: z.number().int().nonnegative(),
  outputTokens: z.number().int().nonnegative(),
});

export const gatewayEventSchema = z.discriminatedUnion('type', [
  z.strictObject({
    type: z.literal('start'),
    provider: z.string().min(1),
    model: z.string().min(1),
  }),
  z.strictObject({
    type: z.literal('text'),
    delta: z.string(),
  }),
  z.strictObject({
    type: z.literal('reasoning'),
    delta: z.string(),
  }),
  z.strictObject({
    type: z.literal('toolCall'),
    id: z.string().min(1),
    name: z.string().min(1),
    input: z.unknown(),
  }),
  z.strictObject({
    type: z.literal('usage'),
    usage: gatewayUsageSchema,
  }),
  z.strictObject({
    type: z.literal('retry'),
    attempt: z.number().int().positive(),
    max: z.number().int().positive(),
    reason: z.string().min(1),
  }),
  z.strictObject({
    type: z.literal('reset'),
  }),
  z.strictObject({
    type: z.literal('switched'),
    from: z.string().min(1),
    to: z.string().min(1),
  }),
  z.strictObject({
    type: z.literal('done'),
  }),
  z.strictObject({
    type: z.literal('error'),
    code: z.string().min(1),
    message: z.string().min(1),
  }),
]);

export type GatewayUsage = z.infer<typeof gatewayUsageSchema>;
export type GatewayEvent = z.infer<typeof gatewayEventSchema>;
