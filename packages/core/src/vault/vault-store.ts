import { join } from 'node:path';
import { newId, type Redactor } from '@athanga/shared';
import type { ProviderKeyPurpose, ProviderKeysRepo } from '../db/repositories.js';
import { CoreError } from '../router.js';
import {
  VAULT_FILE_NAME,
  createEmptyVaultFile,
  readVaultFile,
  writeVaultFileAtomic,
  type VaultBackend,
  type VaultCipher,
  type VaultFile,
} from './cipher.js';
import { PasswordCipher } from './password-cipher.js';

export interface VaultKeyInfo {
  id: string;
  provider: string;
  label: string;
  last4: string;
  purposes: ProviderKeyPurpose[];
  enabled: boolean;
  sortOrder: number;
  createdAt: string;
  needsReentry: boolean;
}

export interface VaultStatus {
  backend: VaultBackend;
  locked: boolean;
  needsPasswordSetup: boolean;
}

export interface VaultStoreOptions {
  dataDir: string;
  keysRepo: ProviderKeysRepo;
  redactor: Redactor;
  /** OS keyring cipher (`safeStorage`). If null or unavailable, falls back to password vault. */
  safeStorageCipher?: VaultCipher | null | undefined;
  /** Optional custom password cipher instance (defaults to `new PasswordCipher()`). */
  passwordCipher?: PasswordCipher | undefined;
}

/**
 * Manages encrypted API keys in `vault.json` alongside safe metadata in SQLite `provider_keys`.
 * Plaintext secrets are kept in memory only for `Redactor` registration and internal `getSecret()`.
 */
export class VaultStore {
  private readonly vaultPath: string;
  private readonly keysRepo: ProviderKeysRepo;
  private readonly redactor: Redactor;
  private readonly safeStorageCipher: VaultCipher | null;
  private readonly passwordCipher: PasswordCipher;

  private file: VaultFile;
  private readonly memorySecrets = new Map<string, string>();
  private readonly needsReentryIds = new Set<string>();
  private loaded = false;

  constructor(options: VaultStoreOptions) {
    this.vaultPath = join(options.dataDir, VAULT_FILE_NAME);
    this.keysRepo = options.keysRepo;
    this.redactor = options.redactor;
    this.safeStorageCipher = options.safeStorageCipher ?? null;
    this.passwordCipher = options.passwordCipher ?? new PasswordCipher();

    const existing = readVaultFile(this.vaultPath);
    if (existing) {
      this.file = existing;
    } else {
      const initialBackend: VaultBackend = this.safeStorageCipher ? 'safeStorage' : 'password';
      this.file = createEmptyVaultFile(initialBackend);
    }
  }

  getStatus(): VaultStatus {
    if (this.file.backend === 'safeStorage') {
      return {
        backend: 'safeStorage',
        locked: false,
        needsPasswordSetup: false,
      };
    }
    const needsPasswordSetup = !this.file.kdf || !this.file.verifier;
    return {
      backend: 'password',
      locked: !this.passwordCipher.isUnlocked(),
      needsPasswordSetup,
    };
  }

  /** Attempts to decrypt all stored keys into memory and register them with `Redactor`. */
  async warmUp(): Promise<void> {
    if (this.file.backend === 'password' && !this.passwordCipher.isUnlocked()) {
      return;
    }
    this.needsReentryIds.clear();
    const cipher = this.getActiveCipher();
    for (const keyId of Object.keys(this.file.entries)) {
      const ciphertext = this.file.entries[keyId];
      if (!ciphertext) {
        continue;
      }
      try {
        const plain = await cipher.decrypt(ciphertext, keyId);
        this.memorySecrets.set(keyId, plain);
        this.redactor.registerSecret(plain);
      } catch {
        this.needsReentryIds.add(keyId);
      }
    }
    this.loaded = true;
  }

  /** Initializes a password vault when `backend === 'password'` and no password is set yet. */
  async setPassword(password: string): Promise<void> {
    if (password.length < 4) {
      throw new CoreError('INVALID_PARAMS', 'Vault password must be at least 4 characters');
    }
    if (this.file.backend === 'password' && this.file.kdf && this.file.verifier) {
      throw new CoreError('INVALID_PARAMS', 'Vault password is already set. Use unlock or reset.');
    }
    if (Object.keys(this.file.entries).length > 0) {
      throw new CoreError(
        'INVALID_PARAMS',
        'Vault already contains encrypted entries. Reset before changing protection mode.',
      );
    }

    const { kdf, verifier } = await this.passwordCipher.initialize(password);
    this.file = {
      version: 1,
      backend: 'password',
      kdf,
      verifier,
      entries: {},
    };
    writeVaultFileAtomic(this.vaultPath, this.file);
    this.loaded = true;
  }

  /** Unlocks a password-backed vault and registers decrypted secrets with `Redactor`. */
  async unlock(password: string): Promise<void> {
    if (this.file.backend !== 'password' || !this.file.kdf || !this.file.verifier) {
      throw new CoreError('INVALID_PARAMS', 'Password vault is not configured');
    }
    const ok = await this.passwordCipher.unlock(password, this.file.kdf, this.file.verifier);
    if (!ok) {
      throw new CoreError('PERMISSION_DENIED', 'Incorrect vault password');
    }
    await this.warmUp();
  }

  /**
   * Adds an encrypted API key for a provider (multiple keys per provider allowed).
   * Returns metadata only — never the key.
   */
  async addKey(input: {
    provider: string;
    label: string;
    key: string;
    purposes?: ProviderKeyPurpose[] | undefined;
  }): Promise<VaultKeyInfo> {
    const provider = input.provider.trim();
    const label = input.label.trim();
    const key = input.key.trim();
    const purposes: ProviderKeyPurpose[] =
      input.purposes && input.purposes.length > 0 ? [...new Set(input.purposes)] : ['chat'];

    if (!provider || !label || !key) {
      throw new CoreError('INVALID_PARAMS', 'Provider, label, and key are required');
    }

    const status = this.getStatus();
    if (status.backend === 'password' && status.needsPasswordSetup) {
      throw new CoreError('VAULT_UNAVAILABLE', 'Set a vault password before adding keys');
    }
    if (status.backend === 'password' && status.locked) {
      throw new CoreError('VAULT_UNAVAILABLE', 'Unlock the vault before adding keys');
    }

    const keyId = newId();
    const cipher = this.getActiveCipher();
    let ciphertext: string;
    try {
      ciphertext = await cipher.encrypt(key, keyId);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (
        this.file.backend === 'safeStorage' &&
        Object.keys(this.file.entries).length === 0 &&
        msg.includes('VAULT_UNAVAILABLE')
      ) {
        // Switch cleanly to password mode when no real OS keyring exists (e.g. Linux basic_text).
        this.file = createEmptyVaultFile('password');
        writeVaultFileAtomic(this.vaultPath, this.file);
        throw new CoreError(
          'VAULT_UNAVAILABLE',
          'No OS keyring available. Set a vault password to store keys.',
        );
      }
      throw new CoreError('VAULT_UNAVAILABLE', 'Failed to encrypt key with vault backend');
    }

    this.file.entries[keyId] = ciphertext;
    writeVaultFileAtomic(this.vaultPath, this.file);

    const last4 = key.length >= 4 ? key.slice(-4) : key;
    const record = this.keysRepo.insert({
      id: keyId,
      providerId: provider,
      label,
      last4,
      purposes,
    });

    this.memorySecrets.set(keyId, key);
    this.redactor.registerSecret(key);
    this.needsReentryIds.delete(keyId);

    return {
      id: record.id,
      provider: record.providerId,
      label: record.label,
      last4: record.last4,
      purposes: record.purposes,
      enabled: record.enabled,
      sortOrder: record.sortOrder,
      createdAt: record.createdAt,
      needsReentry: false,
    };
  }

  /** Lists safe key metadata only (never secrets). */
  async listKeys(): Promise<VaultKeyInfo[]> {
    if (!this.loaded && (this.file.backend === 'safeStorage' || this.passwordCipher.isUnlocked())) {
      await this.warmUp();
    }
    return this.keysRepo.list().map((record) => ({
      id: record.id,
      provider: record.providerId,
      label: record.label,
      last4: record.last4,
      purposes: record.purposes,
      enabled: record.enabled,
      sortOrder: record.sortOrder,
      createdAt: record.createdAt,
      needsReentry: !this.file.entries[record.id] || this.needsReentryIds.has(record.id),
    }));
  }

  /** Deletes a key from `vault.json`, `provider_keys`, memory, and `Redactor`. */
  deleteKey(keyId: string): void {
    const existing = this.memorySecrets.get(keyId);
    if (existing !== undefined) {
      this.redactor.unregisterSecret(existing);
      this.memorySecrets.delete(keyId);
    }
    this.needsReentryIds.delete(keyId);

    const hadEntry = keyId in this.file.entries;
    if (hadEntry) {
      delete this.file.entries[keyId];
      writeVaultFileAtomic(this.vaultPath, this.file);
    }

    const hadRow = this.keysRepo.delete(keyId);
    if (!hadEntry && !hadRow) {
      throw new CoreError('NOT_FOUND', `Key not found: ${keyId}`);
    }
  }

  /** Enables or disables a key without deleting it (applies live to the router). */
  setEnabled(keyId: string, enabled: boolean): void {
    const updated = this.keysRepo.setEnabled(keyId, enabled);
    if (!updated) {
      throw new CoreError('NOT_FOUND', `Key not found: ${keyId}`);
    }
  }

  /** Updates key routing order atomically; any omitted keys remain after the listed ones. */
  reorder(orderedKeyIds: readonly string[]): void {
    const existing = this.keysRepo.list().map((k) => k.id);
    const seen = new Set<string>();
    const merged: string[] = [];
    for (const id of orderedKeyIds) {
      if (existing.includes(id) && !seen.has(id)) {
        seen.add(id);
        merged.push(id);
      }
    }
    for (const id of existing) {
      if (!seen.has(id)) {
        merged.push(id);
      }
    }
    this.keysRepo.reorder(merged);
  }

  /**
   * Internal-only secret reader for Core services (M5, M9).
   * NEVER expose this method over RPC.
   */
  async getSecret(keyId: string): Promise<string> {
    const cached = this.memorySecrets.get(keyId);
    if (cached !== undefined) {
      return cached;
    }
    const status = this.getStatus();
    if (status.backend === 'password' && status.locked) {
      throw new CoreError('VAULT_UNAVAILABLE', 'Vault is locked');
    }
    const ciphertext = this.file.entries[keyId];
    if (!ciphertext) {
      throw new CoreError('NOT_FOUND', `Key not found in vault: ${keyId}`);
    }
    try {
      const plain = await this.getActiveCipher().decrypt(ciphertext, keyId);
      this.memorySecrets.set(keyId, plain);
      this.redactor.registerSecret(plain);
      this.needsReentryIds.delete(keyId);
      return plain;
    } catch {
      this.needsReentryIds.add(keyId);
      throw new CoreError(
        'VAULT_UNAVAILABLE',
        'Stored key could not be decrypted; please re-enter it.',
      );
    }
  }

  /** Permanently resets the vault (wipes `vault.json` entries and `provider_keys`; keeps chats). */
  reset(): void {
    for (const secret of this.memorySecrets.values()) {
      this.redactor.unregisterSecret(secret);
    }
    this.memorySecrets.clear();
    this.needsReentryIds.clear();
    this.passwordCipher.lock();
    this.keysRepo.clearAll();

    const nextBackend: VaultBackend = this.safeStorageCipher ? 'safeStorage' : 'password';
    this.file = createEmptyVaultFile(nextBackend);
    writeVaultFileAtomic(this.vaultPath, this.file);
    this.loaded = false;
  }

  /** Clears decrypted secrets from memory and zeroes any password-derived key. */
  lock(): void {
    for (const secret of this.memorySecrets.values()) {
      this.redactor.unregisterSecret(secret);
    }
    this.memorySecrets.clear();
    this.passwordCipher.lock();
    this.loaded = false;
  }

  /**
   * Stores an encrypted OAuth token (kind `oauth`, WP-13 Condition #12).
   * Stored in `vault.json.oauthTokens` — NEVER listed by `vault.list()` / Keys page.
   */
  async setOAuthToken(serverId: string, tokenJson: string): Promise<void> {
    const status = this.getStatus();
    if (status.backend === 'password' && status.locked) {
      throw new CoreError('VAULT_UNAVAILABLE', 'Vault is locked');
    }
    const aadKey = `oauth:${serverId}`;
    const ciphertext = await this.getActiveCipher().encrypt(tokenJson, aadKey);
    const nextTokens = { ...(this.file.oauthTokens ?? {}), [serverId]: ciphertext };
    this.file = { ...this.file, oauthTokens: nextTokens };
    writeVaultFileAtomic(this.vaultPath, this.file);
    this.redactor.registerSecret(tokenJson);
  }

  /** Reads an encrypted OAuth token (internal-only, never exposed on RPC). */
  async getOAuthToken(serverId: string): Promise<string | null> {
    const ciphertext = this.file.oauthTokens?.[serverId];
    if (!ciphertext) {
      return null;
    }
    const status = this.getStatus();
    if (status.backend === 'password' && status.locked) {
      throw new CoreError('VAULT_UNAVAILABLE', 'Vault is locked');
    }
    const plain = await this.getActiveCipher().decrypt(ciphertext, `oauth:${serverId}`);
    this.redactor.registerSecret(plain);
    return plain;
  }

  /** Removes a stored OAuth token. */
  deleteOAuthToken(serverId: string): void {
    if (!this.file.oauthTokens || !(serverId in this.file.oauthTokens)) {
      return;
    }
    const nextTokens = { ...this.file.oauthTokens };
    delete nextTokens[serverId];
    this.file = { ...this.file, oauthTokens: nextTokens };
    writeVaultFileAtomic(this.vaultPath, this.file);
  }

  private getActiveCipher(): VaultCipher {
    if (this.file.backend === 'password') {
      return this.passwordCipher;
    }
    if (!this.safeStorageCipher) {
      throw new CoreError('VAULT_UNAVAILABLE', 'OS keyring is unavailable');
    }
    return this.safeStorageCipher;
  }
}
