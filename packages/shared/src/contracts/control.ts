import { z } from 'zod';
import { uuidSchema } from './ids.js';

/**
 * Private Main <-> Core control channel messages (F-01, Part 5.9).
 * Never exposed to the renderer.
 */
export const controlMessageSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('paths'),
    dataDir: z.string().min(1),
    logsDir: z.string().min(1),
  }),
  z.strictObject({
    kind: z.literal('ready'),
  }),
  z.strictObject({
    kind: z.literal('encrypt'),
    id: uuidSchema,
    plaintext: z.string(),
  }),
  z.strictObject({
    kind: z.literal('decrypt'),
    id: uuidSchema,
    ciphertext: z.string(),
  }),
  z.strictObject({
    kind: z.literal('cryptoResult'),
    id: uuidSchema,
    ok: z.boolean(),
    value: z.string().optional(),
    error: z.string().optional(),
  }),
  z.strictObject({
    kind: z.literal('folderGrant'),
    path: z.string().min(1),
  }),
  z.strictObject({
    kind: z.literal('openExternal'),
    id: uuidSchema,
    url: z.url({ protocol: /^https$/ }),
  }),
  z.strictObject({
    kind: z.literal('activeRuns'),
    id: uuidSchema,
  }),
  z.strictObject({
    kind: z.literal('activeRunsResult'),
    id: uuidSchema,
    count: z.number().int().nonnegative(),
  }),
  z.strictObject({
    kind: z.literal('shutdown'),
  }),
]);

export type ControlMessage = z.infer<typeof controlMessageSchema>;
