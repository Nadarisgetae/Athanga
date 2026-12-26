import { z } from 'zod';
import { appErrorPayloadSchema } from './errors.js';
import { uuidSchema } from './ids.js';

export const PROTOCOL_VERSION = 1;

export const helloMessageSchema = z.strictObject({
  kind: z.literal('hello'),
  protocolVersion: z.number().int().positive(),
  /** Fresh UUID per Core boot so UI distinguishes reload vs Core restart (CR-005). */
  coreInstanceId: uuidSchema.optional(),
});

export const requestMessageSchema = z.strictObject({
  kind: z.literal('request'),
  id: uuidSchema,
  method: z.string().regex(/^[a-z][a-zA-Z0-9]*\.[a-z][a-zA-Z0-9]*$/, 'Expected namespace.verb'),
  params: z.unknown(),
});

export const responseMessageSchema = z.union([
  z.strictObject({
    kind: z.literal('response'),
    id: uuidSchema,
    ok: z.literal(true),
    result: z.unknown(),
  }),
  z.strictObject({
    kind: z.literal('response'),
    id: uuidSchema,
    ok: z.literal(false),
    error: appErrorPayloadSchema,
  }),
]);

export const cancelMessageSchema = z.strictObject({
  kind: z.literal('cancel'),
  id: uuidSchema,
});

export const eventMessageSchema = z.strictObject({
  kind: z.literal('event'),
  stream: z.string().min(1),
  seq: z.number().int().nonnegative(),
  type: z.string().min(1),
  data: z.unknown(),
});

export const protocolMessageSchema = z.union([
  helloMessageSchema,
  requestMessageSchema,
  responseMessageSchema,
  cancelMessageSchema,
  eventMessageSchema,
]);

export type HelloMessage = z.infer<typeof helloMessageSchema>;
export type RequestMessage = z.infer<typeof requestMessageSchema>;
export type ResponseMessage = z.infer<typeof responseMessageSchema>;
export type CancelMessage = z.infer<typeof cancelMessageSchema>;
export type EventMessage = z.infer<typeof eventMessageSchema>;
export type ProtocolMessage = z.infer<typeof protocolMessageSchema>;
