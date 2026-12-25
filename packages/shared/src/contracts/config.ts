import { z } from 'zod';
import { taskClassSchema } from './catalog.js';

export const scopeSettingSchema = z.enum(['on', 'off', 'inherit']);
export type ScopeSetting = z.infer<typeof scopeSettingSchema>;

/**
 * Schema for `.athanga/config.json` v1 (F-08, rule 3.2 #7).
 * Strict object: projects may override only models, scopes, and limits —
 * never API keys, trust flags, or permission rules.
 */
export const projectConfigV1Schema = z.strictObject({
  version: z.literal(1),
  models: z
    .strictObject({
      priority: z.partialRecord(taskClassSchema, z.string().min(1)).optional(),
    })
    .optional(),
  scopes: z.record(z.string().min(1), scopeSettingSchema).optional(),
  limits: z
    .strictObject({
      maxParallelRuns: z.number().int().min(1).max(16).default(2),
      maxSteps: z.number().int().min(1).max(500).optional(),
    })
    .optional(),
});

export type ProjectConfigV1 = z.infer<typeof projectConfigV1Schema>;
