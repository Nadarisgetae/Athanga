import { validateProviderBaseUrl, type ProviderConfig } from '@athanga/gateway';
import type { Redactor } from '@athanga/shared';
import { z } from 'zod';
import type { ProviderKeysRepo, SettingsRepo } from '../db/repositories.js';
import type { EventBus } from '../event-bus.js';
import {
  parseOpenRouterKeyResponse,
  type KeyGroupsRepo,
  type LimitTracker,
  type ModelAccess,
} from '../keys/index.js';
import { CoreError, defineMethod, type Router } from '../router.js';
import type { Service } from '../service.js';
import type { VaultStore } from '../vault/vault-store.js';

export const KEYS_SETTINGS_FREE_ONLY = 'keys.freeModelsOnly';

const limitDimensionSchema = z.enum([
  'requests',
  'tokens_in',
  'tokens_out',
  'tokens_total',
  'money',
]);
const limitWindowSchema = z.enum(['minute', 'hour', 'day', 'month']);
const keyTierSchema = z.enum(['free', 'paid', 'unknown']);

const manualLimitOverrideSchema = z.strictObject({
  model: z.string().min(1).max(200),
  dimension: limitDimensionSchema,
  window: limitWindowSchema,
  limit: z.number().nonnegative(),
});

const limitBucketSchema = z.strictObject({
  scopeType: z.enum(['key', 'group']),
  scopeId: z.string(),
  providerId: z.string(),
  model: z.string(),
  dimension: limitDimensionSchema,
  window: limitWindowSchema,
  windowKind: z.enum(['rolling', 'fixed']),
  resetRule: z.enum(['header', 'utc_midnight', 'pacific_midnight', 'rolling']),
  limit: z.number().nullable(),
  used: z.number(),
  remaining: z.number().nullable(),
  resetsAt: z.string().nullable(),
  source: z.enum(['provider_live', 'provider_endpoint', 'counted', 'user', 'unknown']),
  readAt: z.string().nullable(),
  drift: z.number().nullable(),
  inferredWindow: z.boolean().optional(),
});

const trafficSummarySchema = z.strictObject({
  requests: z.number(),
  tokensIn: z.number(),
  tokensOut: z.number(),
  estimatedCount: z.number(),
});

const hourlyTrafficSchema = trafficSummarySchema.extend({
  hourIso: z.string(),
});

const modelCapacitySchema = z.strictObject({
  model: z.string(),
  name: z.string(),
  access: z.enum(['free', 'paid', 'mixed', 'unknown']),
  contextTokens: z.number(),
  rpmLeft: z.number().nullable(),
  tpmLeft: z.number().nullable(),
  tpdLeft: z.number().nullable(),
  todayTokensIn: z.number(),
  todayTokensOut: z.number(),
  todayRequests: z.number(),
});

const keySummarySchema = z.strictObject({
  id: z.string(),
  providerId: z.string(),
  label: z.string(),
  last4: z.string(),
  order: z.number(),
  enabled: z.boolean(),
  addedAt: z.string(),
  groupId: z.string().nullable(),
  groupLabel: z.string().nullable(),
  tier: keyTierSchema,
  status: z.string(),
  leftNowLabel: z.string(),
  numbersFrom: z.string(),
  requestsRunning: z.number(),
  lastUsedAt: z.string().nullable(),
  lastError: z.string().nullable(),
});

const providerOverviewSchema = z.strictObject({
  providerId: z.string(),
  name: z.string(),
  source: z.enum(['builtin', 'custom']),
  baseUrl: z.string(),
  termsUrl: z.string().nullable(),
  limitProfile: z.enum(['groq', 'openai', 'anthropic', 'openrouter', 'gemini', 'custom']),
  activeKeys: z.number(),
  totalKeys: z.number(),
  leftNowLabel: z.string(),
  status: z.string(),
  requestsLastHour: z.number(),
  keys: z.array(keySummarySchema),
  proposedGroups: z.array(
    z.strictObject({
      groupId: z.string(),
      label: z.string(),
      keyIds: z.array(z.string()),
      reason: z.string(),
    }),
  ),
});

const keyDetailsSchema = z.strictObject({
  key: keySummarySchema,
  providerName: z.string(),
  termsUrl: z.string().nullable(),
  limitProfile: z.enum(['groq', 'openai', 'anthropic', 'openrouter', 'gemini', 'custom']),
  groupMembers: z.array(z.strictObject({ id: z.string(), label: z.string(), last4: z.string() })),
  buckets: z.array(limitBucketSchema),
  trafficLastHour: trafficSummarySchema,
  trafficToday: trafficSummarySchema,
  trafficAutocompleteToday: trafficSummarySchema,
  hourlyLast24h: z.array(hourlyTrafficSchema),
  modelsAvailable: z.number(),
  modelsFree: z.number(),
  models: z.array(modelCapacitySchema),
  manualOverrides: z.array(manualLimitOverrideSchema),
  lastReadAt: z.string().nullable(),
});

export const keysOverviewMethod = defineMethod('keys.overview', {
  params: z.strictObject({}),
  result: z.strictObject({
    activeKeys: z.number(),
    totalKeys: z.number(),
    providersCount: z.number(),
    requestsLastHour: z.number(),
    freeModelsOnly: z.boolean(),
    providers: z.array(providerOverviewSchema),
  }),
});

export const keysDetailsMethod = defineMethod('keys.details', {
  params: z.strictObject({ keyId: z.string().min(1) }),
  result: keyDetailsSchema,
});

export const keysRefreshMethod = defineMethod('keys.refresh', {
  params: z.strictObject({ keyId: z.string().min(1) }),
  result: z.strictObject({
    refreshed: z.boolean(),
    message: z.string().optional(),
    details: keyDetailsSchema,
  }),
});

export const keysSetLimitsMethod = defineMethod('keys.setLimits', {
  params: z.strictObject({
    keyId: z.string().min(1),
    overrides: z.array(manualLimitOverrideSchema).max(100),
  }),
  result: keyDetailsSchema,
});

export const keysSetGroupMethod = defineMethod('keys.setGroup', {
  params: z.strictObject({
    keyId: z.string().min(1),
    groupId: z.string().nullable().optional(),
    newGroupLabel: z.string().min(1).max(100).optional(),
  }),
  result: keyDetailsSchema,
});

export const keysConfirmGroupMethod = defineMethod('keys.confirmGroup', {
  params: z.strictObject({
    groupId: z.string().min(1),
    accept: z.boolean(),
    keyIds: z.array(z.string().min(1)).optional(),
  }),
  result: z.strictObject({ ok: z.literal(true) }),
});

export const keysSetTierMethod = defineMethod('keys.setTier', {
  params: z.strictObject({
    keyId: z.string().min(1),
    tier: keyTierSchema,
  }),
  result: keyDetailsSchema,
});

export const keysRefreshModelsMethod = defineMethod('keys.refreshModels', {
  params: z.strictObject({
    providerId: z.string().min(1),
    keyId: z.string().min(1).optional(),
  }),
  result: z.strictObject({
    ok: z.boolean(),
    count: z.number(),
    freeCount: z.number(),
    error: z.string().optional(),
  }),
});

export const keysGetSettingsMethod = defineMethod('keys.getSettings', {
  params: z.strictObject({}),
  result: z.strictObject({ freeModelsOnly: z.boolean() }),
});

export const keysSetFreeOnlyMethod = defineMethod('keys.setFreeOnly', {
  params: z.strictObject({ enabled: z.boolean() }),
  result: z.strictObject({ freeModelsOnly: z.boolean() }),
});

export interface KeysServiceHandles {
  tracker: LimitTracker;
  keysRepo: ProviderKeysRepo;
  groupsRepo: KeyGroupsRepo;
  settingsRepo: SettingsRepo;
  vaultStore: VaultStore;
  resolveProvider: (providerId: string) => ProviderConfig | undefined;
  redactor: Redactor;
  allowLoopbackForTests?: boolean | undefined;
  fetchImpl?: typeof fetch | undefined;
}

function buildAuthHeader(provider: ProviderConfig, apiKey: string): Record<string, string> {
  if (provider.authStrategy === 'x-api-key') {
    return { 'x-api-key': apiKey };
  }
  if (provider.authStrategy === 'x-goog-api-key') {
    return { 'x-goog-api-key': apiKey };
  }
  if (provider.authStrategy === 'custom-header' && provider.authHeaderName) {
    return { [provider.authHeaderName]: `${provider.authPrefix ?? ''}${apiKey}` };
  }
  return { Authorization: `Bearer ${apiKey}` };
}

function classifyFromModelPricing(
  providerId: string,
  modelId: string,
  pricing: unknown,
): ModelAccess {
  if (providerId.toLowerCase() === 'openrouter' && modelId.endsWith(':free')) {
    return 'free';
  }
  if (pricing && typeof pricing === 'object' && !Array.isArray(pricing)) {
    const p = pricing as { prompt?: string | number; completion?: string | number };
    const promptVal = p.prompt !== undefined ? Number(p.prompt) : NaN;
    const compVal = p.completion !== undefined ? Number(p.completion) : NaN;
    if (Number.isFinite(promptVal) && Number.isFinite(compVal)) {
      return promptVal === 0 && compVal === 0 ? 'free' : 'paid';
    }
  }
  return 'unknown';
}

/**
 * Exposes `keys.*` RPC methods for `AC-1` (owner `M5`).
 * Never exposes full API key material in responses or errors.
 */
export class KeysService implements Service {
  readonly name = 'keys';
  private handles: KeysServiceHandles | null = null;

  attach(handles: KeysServiceHandles): void {
    this.handles = handles;
  }

  private requireHandles(): KeysServiceHandles {
    if (!this.handles) {
      throw new CoreError('ENV_UNAVAILABLE', 'Keys details service is not initialized yet');
    }
    return this.handles;
  }

  private requireDetails(keyId: string) {
    const details = this.requireHandles().tracker.getDetails(keyId);
    if (!details) {
      throw new CoreError('NOT_FOUND', `Key not found: ${keyId}`);
    }
    return details;
  }

  register(router: Router, bus: EventBus): void {
    router.register(keysOverviewMethod, 'M5', () => this.requireHandles().tracker.getOverview());

    router.register(keysDetailsMethod, 'M5', (params) => this.requireDetails(params.keyId));

    router.register(keysRefreshMethod, 'M5', async (params) => {
      const h = this.requireHandles();
      const key = h.keysRepo.getById(params.keyId);
      if (!key) {
        throw new CoreError('NOT_FOUND', `Key not found: ${params.keyId}`);
      }
      const provider = h.resolveProvider(key.providerId);
      if (!provider) {
        return {
          refreshed: false,
          message: `Unknown provider "${key.providerId}".`,
          details: this.requireDetails(params.keyId),
        };
      }

      if (provider.id.toLowerCase() !== 'openrouter') {
        return {
          refreshed: false,
          message: 'This provider only reports limits in response headers during chat calls.',
          details: this.requireDetails(params.keyId),
        };
      }

      try {
        const base = validateProviderBaseUrl(provider.baseUrl, h.allowLoopbackForTests);
        const secret = await h.vaultStore.getSecret(key.id);
        const fetchFn = h.fetchImpl ?? fetch;
        const res = await fetchFn(`${base}/key`, {
          method: 'GET',
          redirect: 'error',
          headers: buildAuthHeader(provider, secret),
          signal: AbortSignal.timeout(10_000),
        });
        if (!res.ok) {
          return {
            refreshed: false,
            message: `Provider returned HTTP ${res.status}.`,
            details: this.requireDetails(params.keyId),
          };
        }
        const json: unknown = await res.json();
        const parsed = parseOpenRouterKeyResponse(json);
        for (const obs of parsed.observations) {
          h.tracker.applyObservation(key.id, key.providerId, '*', obs);
        }
        if (parsed.isFreeTier !== undefined) {
          h.keysRepo.setTier(key.id, parsed.isFreeTier ? 'free' : 'paid');
        }
        bus.publish('keys', 'status', { keyId: key.id, refreshed: true });
        return {
          refreshed: true,
          details: this.requireDetails(params.keyId),
        };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return {
          refreshed: false,
          message: h.redactor.redactString(msg).slice(0, 200),
          details: this.requireDetails(params.keyId),
        };
      }
    });

    router.register(keysSetLimitsMethod, 'M5', (params) => {
      const h = this.requireHandles();
      const updated = h.keysRepo.setLimitOverrides(params.keyId, params.overrides);
      if (!updated) {
        throw new CoreError('NOT_FOUND', `Key not found: ${params.keyId}`);
      }
      bus.publish('keys', 'status', { keyId: params.keyId, limitsUpdated: true });
      return this.requireDetails(params.keyId);
    });

    router.register(keysSetGroupMethod, 'M5', (params) => {
      const h = this.requireHandles();
      const key = h.keysRepo.getById(params.keyId);
      if (!key) {
        throw new CoreError('NOT_FOUND', `Key not found: ${params.keyId}`);
      }
      if (params.newGroupLabel) {
        const grp = h.groupsRepo.create({
          providerId: key.providerId,
          label: params.newGroupLabel.trim(),
          origin: 'manual',
          confirmed: true,
        });
        h.keysRepo.setGroup(key.id, grp.id);
      } else {
        h.keysRepo.setGroup(key.id, params.groupId ?? null);
      }
      bus.publish('keys', 'status', { keyId: key.id, groupUpdated: true });
      return this.requireDetails(key.id);
    });

    router.register(keysConfirmGroupMethod, 'M5', (params) => {
      const h = this.requireHandles();
      const grp = h.groupsRepo.getById(params.groupId);
      if (!grp) {
        throw new CoreError('NOT_FOUND', `Group not found: ${params.groupId}`);
      }
      if (params.accept) {
        h.groupsRepo.setConfirmed(grp.id, true);
        for (const kid of params.keyIds ?? []) {
          h.keysRepo.setGroup(kid, grp.id);
        }
      } else {
        h.groupsRepo.delete(grp.id);
      }
      bus.publish('keys', 'status', { groupId: grp.id, accepted: params.accept });
      return { ok: true as const };
    });

    router.register(keysSetTierMethod, 'M5', (params) => {
      const h = this.requireHandles();
      const updated = h.keysRepo.setTier(params.keyId, params.tier);
      if (!updated) {
        throw new CoreError('NOT_FOUND', `Key not found: ${params.keyId}`);
      }
      bus.publish('keys', 'status', { keyId: params.keyId, tier: params.tier });
      return this.requireDetails(params.keyId);
    });

    router.register(keysRefreshModelsMethod, 'M5', async (params) => {
      const h = this.requireHandles();
      const provider = h.resolveProvider(params.providerId);
      if (!provider) {
        throw new CoreError('NOT_FOUND', `Unknown provider: ${params.providerId}`);
      }
      const key = params.keyId
        ? h.keysRepo.getById(params.keyId)
        : h.keysRepo.list().find((k) => k.providerId === provider.id && k.enabled);
      if (!key) {
        return { ok: false, count: 0, freeCount: 0, error: 'No enabled key for this provider.' };
      }

      try {
        const base = validateProviderBaseUrl(provider.baseUrl, h.allowLoopbackForTests);
        const secret = await h.vaultStore.getSecret(key.id);
        const fetchFn = h.fetchImpl ?? fetch;
        const res = await fetchFn(`${base}/models`, {
          method: 'GET',
          redirect: 'error',
          headers: buildAuthHeader(provider, secret),
          signal: AbortSignal.timeout(10_000),
        });
        if (!res.ok) {
          return {
            ok: false,
            count: 0,
            freeCount: 0,
            error: `Provider returned HTTP ${res.status}.`,
          };
        }
        const json = (await res.json()) as {
          data?: Array<{ id?: string; pricing?: unknown }>;
        };
        const items = Array.isArray(json.data) ? json.data : [];
        let freeCount = 0;
        let count = 0;
        for (const item of items) {
          if (typeof item.id !== 'string' || !item.id) continue;
          const access = classifyFromModelPricing(provider.id, item.id, item.pricing);
          h.tracker.setModelAccess(provider.id, item.id, access);
          if (access === 'free') freeCount += 1;
          count += 1;
        }
        bus.publish('keys', 'status', { providerId: provider.id, modelsRefreshed: count });
        return { ok: true, count, freeCount };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return {
          ok: false,
          count: 0,
          freeCount: 0,
          error: h.redactor.redactString(msg).slice(0, 200),
        };
      }
    });

    router.register(keysGetSettingsMethod, 'M5', () => ({
      freeModelsOnly: this.requireHandles().settingsRepo.get(KEYS_SETTINGS_FREE_ONLY) === true,
    }));

    router.register(keysSetFreeOnlyMethod, 'M5', (params) => {
      const h = this.requireHandles();
      h.settingsRepo.set(KEYS_SETTINGS_FREE_ONLY, params.enabled);
      bus.publish('keys', 'status', { freeModelsOnly: params.enabled });
      return { freeModelsOnly: params.enabled };
    });
  }

  async stop(): Promise<void> {
    this.handles = null;
  }
}
