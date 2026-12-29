import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { z } from 'zod';
import type { ControlChannel } from '../control.js';

export const VAULT_FILE_NAME = 'vault.json';

export const vaultBackendSchema = z.enum(['safeStorage', 'password']);
export type VaultBackend = z.infer<typeof vaultBackendSchema>;

export const scryptParamsSchema = z.strictObject({
  algo: z.literal('scrypt'),
  salt: z.string().min(1),
  n: z.number().int().positive(),
  r: z.number().int().positive(),
  p: z.number().int().positive(),
  keylen: z.number().int().positive(),
});
export type ScryptParams = z.infer<typeof scryptParamsSchema>;

export const vaultFileSchema = z.strictObject({
  version: z.literal(1),
  backend: vaultBackendSchema,
  kdf: scryptParamsSchema.optional(),
  verifier: z.string().optional(),
  entries: z.record(z.string().min(1), z.string().min(1)),
  /** Separate encrypted bucket for MCP OAuth tokens (never shown on Keys page). */
  oauthTokens: z.record(z.string().min(1), z.string().min(1)).optional(),
});
export type VaultFile = z.infer<typeof vaultFileSchema>;

/** Async cipher interface so Core tests run in plain Node without Electron. */
export interface VaultCipher {
  readonly backend: VaultBackend;
  encrypt(plaintext: string, keyId: string): Promise<string>;
  decrypt(ciphertext: string, keyId: string): Promise<string>;
}

/** Creates an empty v1 vault file for the given backend. */
export function createEmptyVaultFile(backend: VaultBackend): VaultFile {
  return {
    version: 1,
    backend,
    entries: {},
  };
}

/** Reads and validates `vault.json`, returning `null` if it does not exist yet. */
export function readVaultFile(filePath: string): VaultFile | null {
  if (!existsSync(filePath)) {
    return null;
  }
  const raw = readFileSync(filePath, 'utf8');
  return vaultFileSchema.parse(JSON.parse(raw));
}

/** Atomically writes `vault.json` (temp file then rename) so a crash cannot half-write it. */
export function writeVaultFileAtomic(filePath: string, data: VaultFile): void {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.tmp`;
  writeFileSync(tmpPath, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
  renameSync(tmpPath, filePath);
}

/** Cipher adapter backed by Main's async Electron `safeStorage` over the control channel. */
export class ControlChannelCipher implements VaultCipher {
  readonly backend = 'safeStorage' as const;
  private readonly control: ControlChannel;

  constructor(control: ControlChannel) {
    this.control = control;
  }

  async encrypt(plaintext: string, _keyId: string): Promise<string> {
    return this.control.encrypt(plaintext);
  }

  async decrypt(ciphertext: string, _keyId: string): Promise<string> {
    return this.control.decrypt(ciphertext);
  }
}
