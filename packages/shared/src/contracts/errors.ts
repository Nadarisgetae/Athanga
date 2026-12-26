import { z } from 'zod';

/** Stable error codes shared across Core and UI (CR-004 removes LICENSE_INVALID). */
export const ERROR_CODES = [
  'PROTOCOL_MISMATCH',
  'INVALID_PARAMS',
  'NOT_FOUND',
  'CANCELLED',
  'CORE_RESTARTED',
  'REPLAY_GAP',
  'DB_NEWER_THAN_APP',
  'VAULT_UNAVAILABLE',
  'PROVIDER_RATE_LIMIT',
  'PROVIDER_AUTH',
  'PROVIDER_UNAVAILABLE',
  'ALL_PROVIDERS_FAILED',
  'CONTEXT_TOO_LARGE',
  'TOOL_INVALID_INPUT',
  'TOOL_FAILED',
  'PATH_OUTSIDE_PROJECT',
  'PERMISSION_DENIED',
  'ENV_UNAVAILABLE',
] as const;

export const errorCodeSchema = z.enum(ERROR_CODES);
export type ErrorCode = z.infer<typeof errorCodeSchema>;

export const appErrorPayloadSchema = z.strictObject({
  code: errorCodeSchema,
  message: z.string().min(1),
  retryable: z.boolean(),
});

export type AppErrorPayload = z.infer<typeof appErrorPayloadSchema>;
