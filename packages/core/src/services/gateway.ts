import {
  BUILTIN_PROVIDERS,
  ModelGateway,
  createDecoderForProvider,
  getBuiltinProvider,
  getDialect,
  listDialectIds,
  streamSse,
  validateProviderBaseUrl,
  type GatewayRuntimeConfig,
  type ProviderConfig,
} from '@athanga/gateway';
import { modelCatalogEntrySchema, taskClassSchema, type Redactor } from '@athanga/shared';
import { z } from 'zod';
import type { ProvidersRepo, SettingsRepo } from '../db/repositories.js';
import type { EventBus } from '../event-bus.js';
import { CoreError, defineMethod, type Router } from '../router.js';
import type { Service } from '../service.js';
import type { VaultStore } from '../vault/vault-store.js';

const providerSummarySchema = z.strictObject({
  id: z.string(),
  name: z.string(),
  dialect: z.string(),
  baseUrl: z.string(),
  authStrategy: z.enum(['bearer', 'x-api-key', 'x-goog-api-key', 'custom-header']),
  privacyNote: z.string().optional(),
  termsUrl: z.string().optional(),
  source: z.enum(['builtin', 'user']),
});

const gatewayStatusEntrySchema = z.strictObject({
  keyId: z.string(),
  providerId: z.string(),
  label: z.string(),
  last4: z.string(),
  purposes: z.array(z.enum(['chat', 'completion'])),
  state: z.enum(['ready', 'cooling', 'auth_paused', 'disabled']),
  remainingRequests: z.number().nullable(),
  remainingTokens: z.number().nullable(),
  limitSource: z.enum(['reported', 'estimated', 'unknown']),
  cooldownUntil: z.string().nullable(),
});

export const providersListMethod = defineMethod('providers.list', {
  params: z.strictObject({}),
  result: z.strictObject({
    providers: z.array(providerSummarySchema),
    dialects: z.array(z.string()),
  }),
});

export const providersAddMethod = defineMethod('providers.add', {
  params: z.strictObject({
    id: z
      .string()
      .min(1)
      .max(64)
      .regex(/^[a-z0-9-]+$/),
    name: z.string().min(1).max(100),
    dialect: z.string().min(1),
    baseUrl: z.string().min(1),
    authStrategy: z.enum(['bearer', 'x-api-key', 'x-goog-api-key', 'custom-header']).optional(),
    authHeaderName: z.string().optional(),
    authPrefix: z.string().optional(),
    capabilities: z.record(z.string(), z.unknown()).optional(),
  }),
  result: providerSummarySchema,
});

export const providersRemoveMethod = defineMethod('providers.remove', {
  params: z.strictObject({ id: z.string().min(1) }),
  result: z.strictObject({ ok: z.literal(true) }),
});

export const providersTestMethod = defineMethod('providers.test', {
  params: z.strictObject({
    providerId: z.string().min(1),
    keyId: z.string().min(1).optional(),
    model: z.string().min(1).optional(),
  }),
  result: z.strictObject({
    ok: z.boolean(),
    chat: z.boolean(),
    streaming: z.boolean(),
    tools: z.boolean(),
    latencyMs: z.number().nonnegative(),
    error: z.string().optional(),
  }),
});

export const gatewayStatusMethod = defineMethod('gateway.status', {
  params: z.strictObject({}),
  result: z.strictObject({ keys: z.array(gatewayStatusEntrySchema) }),
});

export const GATEWAY_CONFIG_DEFAULTS = {
  retries: 3,
  firstByteTimeoutMs: 20_000,
  stallTimeoutMs: 15_000,
  maxTotalWaitMs: 300_000,
} as const;

export const GATEWAY_SETTINGS_KEYS = {
  priorityModels: 'models.priority',
  retries: 'gateway.retries',
  firstByteTimeoutMs: 'gateway.firstByteTimeoutMs',
  stallTimeoutMs: 'gateway.stallTimeoutMs',
  maxTotalWaitMs: 'gateway.maxTotalWaitMs',
  maxParallelRuns: 'limits.maxParallelRuns',
} as const;

const gatewayConfigSchema = z.strictObject({
  priorityModels: z.partialRecord(taskClassSchema, z.string()),
  retries: z.number().int().min(0).max(10),
  firstByteTimeoutMs: z.number().int().min(1_000).max(120_000),
  stallTimeoutMs: z.number().int().min(1_000).max(120_000),
  maxTotalWaitMs: z.number().int().min(5_000).max(1_800_000),
});

export const gatewayGetConfigMethod = defineMethod('gateway.getConfig', {
  params: z.strictObject({}),
  result: gatewayConfigSchema.extend({
    defaults: z.strictObject({
      retries: z.number().int(),
      firstByteTimeoutMs: z.number().int(),
      stallTimeoutMs: z.number().int(),
      maxTotalWaitMs: z.number().int(),
    }),
  }),
});

export const gatewaySetConfigMethod = defineMethod('gateway.setConfig', {
  params: gatewayConfigSchema.partial(),
  result: gatewayConfigSchema,
});

export const gatewayCatalogMethod = defineMethod('gateway.catalog', {
  params: z.strictObject({ reload: z.boolean().optional() }),
  result: z.strictObject({ models: z.array(modelCatalogEntrySchema) }),
});

export interface GatewayServiceHandles {
  gateway: ModelGateway;
  providersRepo: ProvidersRepo;
  settingsRepo: SettingsRepo;
  vaultStore: VaultStore;
  redactor: Redactor;
  allowLoopbackForTests?: boolean | undefined;
}

/** Loads persisted gateway settings from SQLite `settings` table. */
export function loadGatewayRuntimeConfig(
  settingsRepo: SettingsRepo,
): Partial<GatewayRuntimeConfig> {
  const out: Partial<GatewayRuntimeConfig> = {};
  const priority = settingsRepo.get(GATEWAY_SETTINGS_KEYS.priorityModels);
  if (priority && typeof priority === 'object' && !Array.isArray(priority)) {
    out.priorityModels = priority as GatewayRuntimeConfig['priorityModels'];
  }
  const retries = settingsRepo.get(GATEWAY_SETTINGS_KEYS.retries);
  if (typeof retries === 'number' && Number.isInteger(retries) && retries >= 0 && retries <= 10) {
    out.retries = retries;
  }
  const firstByte = settingsRepo.get(GATEWAY_SETTINGS_KEYS.firstByteTimeoutMs);
  if (typeof firstByte === 'number' && Number.isInteger(firstByte) && firstByte >= 1_000 && firstByte <= 120_000) {
    out.firstByteTimeoutMs = firstByte;
  }
  const stall = settingsRepo.get(GATEWAY_SETTINGS_KEYS.stallTimeoutMs);
  if (typeof stall === 'number' && Number.isInteger(stall) && stall >= 1_000 && stall <= 120_000) {
    out.stallTimeoutMs = stall;
  }
  const maxWait = settingsRepo.get(GATEWAY_SETTINGS_KEYS.maxTotalWaitMs);
  if (typeof maxWait === 'number' && Number.isInteger(maxWait) && maxWait >= 5_000 && maxWait <= 1_800_000) {
    out.maxTotalWaitMs = maxWait;
  }
  return out;
}

/** Exposes `providers.*` and `gateway.*` RPC methods (owner `M5`). */
export class GatewayService implements Service {
  readonly name = 'gateway';
  private handles: GatewayServiceHandles | null = null;

  attach(handles: GatewayServiceHandles): void {
    this.handles = handles;
  }

  getGateway(): ModelGateway | null {
    return this.handles?.gateway ?? null;
  }

  private requireHandles(): GatewayServiceHandles {
    if (!this.handles) {
      throw new CoreError('ENV_UNAVAILABLE', 'Model gateway is not initialized yet');
    }
    return this.handles;
  }

  /** Merges built-in providers with user-added rows from SQLite. */
  resolveAllProviders(): ProviderConfig[] {
    const h = this.requireHandles();
    const map = new Map<string, ProviderConfig>();
    for (const p of BUILTIN_PROVIDERS) {
      map.set(p.id, p);
    }
    for (const row of h.providersRepo.list()) {
      // Ignore placeholder rows auto-inserted by VaultStore before a custom config exists.
      if (!row.baseUrl && map.has(row.id)) {
        continue;
      }
      if (!row.baseUrl) {
        continue;
      }
      const cfg = row.config as Partial<ProviderConfig>;
      map.set(row.id, {
        id: row.id,
        name: row.name,
        dialect: row.format,
        baseUrl: row.baseUrl,
        authStrategy: cfg.authStrategy ?? 'bearer',
        ...(cfg.authHeaderName ? { authHeaderName: cfg.authHeaderName } : {}),
        ...(cfg.authPrefix !== undefined ? { authPrefix: cfg.authPrefix } : {}),
        capabilities: cfg.capabilities ?? {},
        ...(cfg.privacyNote ? { privacyNote: cfg.privacyNote } : {}),
        ...(cfg.termsUrl ? { termsUrl: cfg.termsUrl } : {}),
        source: getBuiltinProvider(row.id) ? 'builtin' : 'user',
      });
    }
    return Array.from(map.values());
  }

  resolveProvider(id: string): ProviderConfig | undefined {
    return this.resolveAllProviders().find((p) => p.id === id);
  }

  register(router: Router, _bus: EventBus): void {
    router.register(providersListMethod, 'M5', () => ({
      providers: this.resolveAllProviders().map((p) => ({
        id: p.id,
        name: p.name,
        dialect: p.dialect,
        baseUrl: p.baseUrl,
        authStrategy: p.authStrategy,
        ...(p.privacyNote ? { privacyNote: p.privacyNote } : {}),
        ...(p.termsUrl ? { termsUrl: p.termsUrl } : {}),
        source: p.source,
      })),
      dialects: listDialectIds(),
    }));

    router.register(providersAddMethod, 'M5', (params) => {
      const h = this.requireHandles();
      let cleanUrl: string;
      try {
        cleanUrl = validateProviderBaseUrl(params.baseUrl, h.allowLoopbackForTests);
      } catch (err) {
        throw new CoreError('INVALID_PARAMS', err instanceof Error ? err.message : 'Invalid URL');
      }
      try {
        getDialect(params.dialect);
      } catch (err) {
        throw new CoreError(
          'INVALID_PARAMS',
          err instanceof Error ? err.message : 'Unknown dialect',
        );
      }

      const authStrategy = params.authStrategy ?? 'bearer';
      const config = {
        authStrategy,
        ...(params.authHeaderName ? { authHeaderName: params.authHeaderName } : {}),
        ...(params.authPrefix !== undefined ? { authPrefix: params.authPrefix } : {}),
        capabilities: params.capabilities ?? {},
      };
      h.providersRepo.upsert({
        id: params.id,
        name: params.name,
        format: params.dialect,
        baseUrl: cleanUrl,
        enabled: true,
        config,
      });

      return {
        id: params.id,
        name: params.name,
        dialect: params.dialect,
        baseUrl: cleanUrl,
        authStrategy,
        source: 'user' as const,
      };
    });

    router.register(providersRemoveMethod, 'M5', (params) => {
      const removed = this.requireHandles().providersRepo.delete(params.id);
      if (!removed) {
        throw new CoreError('NOT_FOUND', `Provider not found: ${params.id}`);
      }
      return { ok: true as const };
    });

    router.register(providersTestMethod, 'M5', async (params) => {
      const h = this.requireHandles();
      const provider = this.resolveProvider(params.providerId);
      if (!provider) {
        throw new CoreError('NOT_FOUND', `Unknown provider: ${params.providerId}`);
      }
      const keys = await h.vaultStore.listKeys();
      const targetKey = params.keyId
        ? keys.find((k) => k.id === params.keyId)
        : keys.find((k) => k.provider === provider.id && k.enabled);
      if (!targetKey) {
        throw new CoreError('NOT_FOUND', `No key found for provider: ${provider.id}`);
      }

      const modelId =
        params.model ??
        h.gateway.catalog.list().find((m) => m.provider === provider.id)?.model ??
        '';
      if (!modelId) {
        throw new CoreError('INVALID_PARAMS', `Specify a model to test provider "${provider.id}"`);
      }

      const start = Date.now();
      try {
        validateProviderBaseUrl(provider.baseUrl, h.allowLoopbackForTests);
        const apiKey = await h.vaultStore.getSecret(targetKey.id);
        const dialect = getDialect(provider.dialect);
        const prepared = dialect.toProviderRequest(
          {
            model: modelId,
            maxOutputTokens: 16,
            messages: [{ role: 'user', parts: [{ type: 'text', text: 'Reply ok' }] }],
            stream: true,
          },
          provider,
          apiKey,
        );
        const decoder = createDecoderForProvider(provider);
        let sawText = false;
        let sawStreamEvent = false;
        let sawTool = false;

        for await (const sse of streamSse(
          prepared.url,
          { headers: prepared.headers, body: prepared.body },
          { firstByteTimeoutMs: 15_000, stallTimeoutMs: 10_000 },
        )) {
          sawStreamEvent = true;
          for (const ev of decoder.push(sse)) {
            if (ev.type === 'text') sawText = true;
            if (ev.type === 'toolCall') sawTool = true;
            if (ev.type === 'error') {
              throw new Error(ev.message);
            }
          }
        }

        h.gateway.clearKeyPause(targetKey.id);
        return {
          ok: true,
          chat: sawText || sawTool,
          streaming: sawStreamEvent,
          tools: sawTool,
          latencyMs: Math.max(0, Date.now() - start),
        };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return {
          ok: false,
          chat: false,
          streaming: false,
          tools: false,
          latencyMs: Math.max(0, Date.now() - start),
          error: h.redactor.redactString(msg),
        };
      }
    });

    router.register(gatewayStatusMethod, 'M5', () => ({
      keys: this.requireHandles().gateway.status(),
    }));

    router.register(gatewayCatalogMethod, 'M5', (params) => ({
      models: params.reload
        ? this.requireHandles().gateway.catalog.reload()
        : this.requireHandles().gateway.catalog.list(),
    }));

    router.register(gatewayGetConfigMethod, 'M5', () => ({
      ...this.requireHandles().gateway.getRuntimeConfig(),
      defaults: { ...GATEWAY_CONFIG_DEFAULTS },
    }));

    router.register(gatewaySetConfigMethod, 'M5', (params) => {
      const h = this.requireHandles();
      const partial: Partial<GatewayRuntimeConfig> = {};
      if (params.priorityModels !== undefined) {
        partial.priorityModels = params.priorityModels;
        h.settingsRepo.set(GATEWAY_SETTINGS_KEYS.priorityModels, params.priorityModels);
      }
      if (params.retries !== undefined) {
        partial.retries = params.retries;
        h.settingsRepo.set(GATEWAY_SETTINGS_KEYS.retries, params.retries);
      }
      if (params.firstByteTimeoutMs !== undefined) {
        partial.firstByteTimeoutMs = params.firstByteTimeoutMs;
        h.settingsRepo.set(GATEWAY_SETTINGS_KEYS.firstByteTimeoutMs, params.firstByteTimeoutMs);
      }
      if (params.stallTimeoutMs !== undefined) {
        partial.stallTimeoutMs = params.stallTimeoutMs;
        h.settingsRepo.set(GATEWAY_SETTINGS_KEYS.stallTimeoutMs, params.stallTimeoutMs);
      }
      if (params.maxTotalWaitMs !== undefined) {
        partial.maxTotalWaitMs = params.maxTotalWaitMs;
        h.settingsRepo.set(GATEWAY_SETTINGS_KEYS.maxTotalWaitMs, params.maxTotalWaitMs);
      }
      // Apply live to the active ModelGateway without restarting Core.
      return h.gateway.updateRuntimeConfig(partial);
    });
  }

  async stop(): Promise<void> {
    this.handles = null;
  }
}
