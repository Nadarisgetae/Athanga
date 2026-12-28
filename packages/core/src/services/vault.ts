import { z } from 'zod';
import { providerKeyPurposeSchema } from '../db/repositories.js';
import type { EventBus } from '../event-bus.js';
import { CoreError, defineMethod, type Router } from '../router.js';
import type { Service } from '../service.js';
import { vaultBackendSchema } from '../vault/cipher.js';
import type { VaultStore } from '../vault/vault-store.js';

const vaultKeyInfoSchema = z.strictObject({
  id: z.string(),
  provider: z.string(),
  label: z.string(),
  last4: z.string(),
  purposes: z.array(providerKeyPurposeSchema),
  enabled: z.boolean(),
  sortOrder: z.number().int().nonnegative(),
  createdAt: z.string(),
  needsReentry: z.boolean(),
});

export const vaultStatusMethod = defineMethod('vault.status', {
  params: z.strictObject({}),
  result: z.strictObject({
    backend: vaultBackendSchema,
    locked: z.boolean(),
    needsPasswordSetup: z.boolean(),
  }),
});

export const vaultAddMethod = defineMethod('vault.add', {
  params: z.strictObject({
    provider: z.string().min(1).max(100),
    label: z.string().min(1).max(100),
    key: z.string().min(1).max(4096),
    purposes: z.array(providerKeyPurposeSchema).optional(),
  }),
  result: vaultKeyInfoSchema,
});

export const vaultListMethod = defineMethod('vault.list', {
  params: z.strictObject({}),
  result: z.strictObject({ keys: z.array(vaultKeyInfoSchema) }),
});

export const vaultDeleteMethod = defineMethod('vault.delete', {
  params: z.strictObject({ keyId: z.string().min(1) }),
  result: z.strictObject({ ok: z.literal(true) }),
});

export const vaultSetPasswordMethod = defineMethod('vault.setPassword', {
  params: z.strictObject({ password: z.string().min(4).max(1024) }),
  result: z.strictObject({ ok: z.literal(true) }),
});

export const vaultUnlockMethod = defineMethod('vault.unlock', {
  params: z.strictObject({ password: z.string().min(1).max(1024) }),
  result: z.strictObject({ ok: z.literal(true) }),
});

export const vaultResetMethod = defineMethod('vault.reset', {
  params: z.strictObject({ confirm: z.literal(true) }),
  result: z.strictObject({ ok: z.literal(true) }),
});

export const vaultSetEnabledMethod = defineMethod('vault.setEnabled', {
  params: z.strictObject({ keyId: z.string().min(1), enabled: z.boolean() }),
  result: z.strictObject({ ok: z.literal(true) }),
});

export const vaultReorderMethod = defineMethod('vault.reorder', {
  params: z.strictObject({ orderedKeyIds: z.array(z.string().min(1)) }),
  result: z.strictObject({ ok: z.literal(true) }),
});

/**
 * UI-facing key vault RPC service (owner `M4`).
 * Deliberately never exposes `getSecret()` or raw key material.
 */
export class VaultService implements Service {
  readonly name = 'vault';
  private store: VaultStore | null = null;

  constructor(initialStore?: VaultStore) {
    this.store = initialStore ?? null;
  }

  attach(store: VaultStore): void {
    this.store = store;
  }

  getStore(): VaultStore | null {
    return this.store;
  }

  private requireStore(): VaultStore {
    if (!this.store) {
      throw new CoreError('VAULT_UNAVAILABLE', 'Vault is not initialized yet');
    }
    return this.store;
  }

  register(router: Router, _bus: EventBus): void {
    router.register(vaultStatusMethod, 'M4', () => this.requireStore().getStatus());
    router.register(vaultAddMethod, 'M4', (params) => this.requireStore().addKey(params));
    router.register(vaultListMethod, 'M4', async () => ({
      keys: await this.requireStore().listKeys(),
    }));
    router.register(vaultDeleteMethod, 'M4', (params) => {
      this.requireStore().deleteKey(params.keyId);
      return { ok: true as const };
    });
    router.register(vaultSetPasswordMethod, 'M4', async (params) => {
      await this.requireStore().setPassword(params.password);
      return { ok: true as const };
    });
    router.register(vaultUnlockMethod, 'M4', async (params) => {
      await this.requireStore().unlock(params.password);
      return { ok: true as const };
    });
    router.register(vaultResetMethod, 'M4', () => {
      this.requireStore().reset();
      return { ok: true as const };
    });
    router.register(vaultSetEnabledMethod, 'M4', (params) => {
      this.requireStore().setEnabled(params.keyId, params.enabled);
      return { ok: true as const };
    });
    router.register(vaultReorderMethod, 'M4', (params) => {
      this.requireStore().reorder(params.orderedKeyIds);
      return { ok: true as const };
    });
  }

  async stop(): Promise<void> {
    this.store?.lock();
    this.store = null;
  }
}
