import { z } from 'zod';

export const taskClassSchema = z.enum(['plan', 'code', 'fast', 'summarize']);
export type TaskClass = z.infer<typeof taskClassSchema>;

export const qualityLevelSchema = z.enum(['basic', 'good', 'best']);
export type QualityLevel = z.infer<typeof qualityLevelSchema>;

export const speedLevelSchema = z.enum(['fast', 'normal', 'slow']);
export type SpeedLevel = z.infer<typeof speedLevelSchema>;

export const keyPurposeSchema = z.enum(['chat', 'completion']);
export type KeyPurpose = z.infer<typeof keyPurposeSchema>;

/** Minimum model quality allowed for each task class during fallback routing (Part 5.7). */
export const TASK_QUALITY_FLOOR: Readonly<Record<TaskClass, QualityLevel>> = {
  fast: 'basic',
  summarize: 'basic',
  code: 'good',
  plan: 'best',
};

export const modelLimitsSchema = z.strictObject({
  rpm: z.number().int().positive().optional(),
  rpd: z.number().int().positive().optional(),
  tpm: z.number().int().positive().optional(),
  tpd: z.number().int().positive().optional(),
});

export const modelCatalogEntrySchema = z.strictObject({
  provider: z.string().min(1),
  model: z.string().min(1),
  name: z.string().min(1),
  contextTokens: z.number().int().positive(),
  maxOutputTokens: z.number().int().positive(),
  tools: z.boolean(),
  parallelTools: z.boolean(),
  vision: z.boolean(),
  json: z.boolean(),
  fim: z.boolean(),
  quality: qualityLevelSchema,
  speed: speedLevelSchema,
  tokenizer: z.string().min(1),
  limits: modelLimitsSchema,
  purposes: z.array(keyPurposeSchema).min(1),
  source: z.enum(['builtin', 'user']),
});

export type ModelLimits = z.infer<typeof modelLimitsSchema>;
export type ModelCatalogEntry = z.infer<typeof modelCatalogEntrySchema>;
