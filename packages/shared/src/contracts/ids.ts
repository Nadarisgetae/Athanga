import { z } from 'zod';

export const uuidSchema = z.uuid();

export const isoUtcSchema = z
  .string()
  .regex(
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/,
    'Expected UTC ISO 8601 timestamp ending in Z',
  );

/** Returns a random UUID v4 using the standard Web Crypto API (browser- and Node-safe). */
export function newId(): string {
  return globalThis.crypto.randomUUID();
}

/** Returns the current UTC time formatted as an ISO 8601 string. */
export function nowIso(): string {
  return new Date().toISOString();
}
