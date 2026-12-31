import { z } from 'zod';
import { inferWindowFromResetMs, parseResetToIso, parseResetValueToMs } from './time-windows.js';
import type { LimitProfileId, ParsedLimitObservation } from './types.js';

export interface ProviderProfileMeta {
  profile: LimitProfileId;
  termsUrl: string | null;
  defaultResetRule: 'header' | 'utc_midnight' | 'pacific_midnight' | 'rolling';
  countsFailed: boolean;
  sharedLimitNote: string | null;
}

export const PROVIDER_LIMIT_PROFILES: Record<string, ProviderProfileMeta> = {
  groq: {
    profile: 'groq',
    termsUrl: 'https://console.groq.com/docs/rate-limits',
    defaultResetRule: 'header',
    countsFailed: true,
    sharedLimitNote: 'Limits are shared by every key from the same Groq organization.',
  },
  openrouter: {
    profile: 'openrouter',
    termsUrl: 'https://openrouter.ai/docs/api-reference/limits.md',
    defaultResetRule: 'utc_midnight',
    countsFailed: true,
    sharedLimitNote: 'Free-model limits are shared by every key on the same OpenRouter account.',
  },
  gemini: {
    profile: 'gemini',
    termsUrl: 'https://ai.google.dev/gemini-api/docs/rate-limits',
    defaultResetRule: 'pacific_midnight',
    countsFailed: true,
    sharedLimitNote: 'Limits are shared by every key from the same Google Cloud project.',
  },
  openai: {
    profile: 'openai',
    termsUrl: 'https://platform.openai.com/docs/guides/rate-limits',
    defaultResetRule: 'header',
    countsFailed: true,
    sharedLimitNote: 'Limits are usually shared by the organization/project.',
  },
  anthropic: {
    profile: 'anthropic',
    termsUrl: 'https://docs.anthropic.com/en/api/rate-limits',
    defaultResetRule: 'header',
    countsFailed: true,
    sharedLimitNote: 'Limits are shared across the Anthropic workspace/organization.',
  },
};

export function getProviderProfileMeta(providerId: string): ProviderProfileMeta {
  const key = providerId.toLowerCase();
  return (
    PROVIDER_LIMIT_PROFILES[key] ?? {
      profile: 'custom',
      termsUrl: null,
      defaultResetRule: 'rolling',
      countsFailed: true,
      sharedLimitNote: null,
    }
  );
}

function normalizeHeaders(headers: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) {
    out[k.toLowerCase()] = v;
  }
  return out;
}

function toNum(v: string | undefined): number | null {
  if (v === undefined) return null;
  const n = Number(v.trim());
  return Number.isFinite(n) && n >= 0 ? n : null;
}

/**
 * Parses provider HTTP response headers according to the provider's limit profile (§4 & §5.5).
 * - Groq: `x-ratelimit-*-requests` ALWAYS means **per day** (RPD); `x-ratelimit-*-tokens` ALWAYS means **per minute** (TPM).
 * - Anthropic: `anthropic-ratelimit-*` headers with full ISO timestamps.
 * - Generic OpenAI-style / Custom: infers window from reset duration and flags `inferredWindow: true`.
 */
export function parseRateLimitHeaders(
  providerId: string,
  rawHeaders: Record<string, string>,
  nowMs = Date.now(),
): ParsedLimitObservation[] {
  const h = normalizeHeaders(rawHeaders);
  const meta = getProviderProfileMeta(providerId);
  const obs: ParsedLimitObservation[] = [];

  if (meta.profile === 'groq') {
    const reqLimit = toNum(h['x-ratelimit-limit-requests']);
    const reqRem = toNum(h['x-ratelimit-remaining-requests']);
    const reqReset = parseResetToIso(h['x-ratelimit-reset-requests'], nowMs);
    if (reqLimit !== null || reqRem !== null) {
      obs.push({
        dimension: 'requests',
        window: 'day', // Groq's request headers are ALWAYS per day (RPD)!
        resetRule: 'header',
        limit: reqLimit,
        remaining: reqRem,
        resetsAt: reqReset,
        source: 'provider_live',
      });
    }

    const tokLimit = toNum(h['x-ratelimit-limit-tokens']);
    const tokRem = toNum(h['x-ratelimit-remaining-tokens']);
    const tokReset = parseResetToIso(h['x-ratelimit-reset-tokens'], nowMs);
    if (tokLimit !== null || tokRem !== null) {
      obs.push({
        dimension: 'tokens_total',
        window: 'minute', // Groq's token headers are ALWAYS per minute (TPM)!
        resetRule: 'header',
        limit: tokLimit,
        remaining: tokRem,
        resetsAt: tokReset,
        source: 'provider_live',
      });
    }
    return obs;
  }

  if (meta.profile === 'anthropic' || h['anthropic-ratelimit-requests-remaining'] !== undefined) {
    const reqLimit = toNum(h['anthropic-ratelimit-requests-limit']);
    const reqRem = toNum(h['anthropic-ratelimit-requests-remaining']);
    const reqReset = parseResetToIso(h['anthropic-ratelimit-requests-reset'], nowMs);
    if (reqLimit !== null || reqRem !== null) {
      obs.push({
        dimension: 'requests',
        window: 'minute',
        resetRule: 'header',
        limit: reqLimit,
        remaining: reqRem,
        resetsAt: reqReset,
        source: 'provider_live',
      });
    }
    const tokLimit = toNum(h['anthropic-ratelimit-tokens-limit']);
    const tokRem = toNum(h['anthropic-ratelimit-tokens-remaining']);
    const tokReset = parseResetToIso(h['anthropic-ratelimit-tokens-reset'], nowMs);
    if (tokLimit !== null || tokRem !== null) {
      obs.push({
        dimension: 'tokens_total',
        window: 'minute',
        resetRule: 'header',
        limit: tokLimit,
        remaining: tokRem,
        resetsAt: tokReset,
        source: 'provider_live',
      });
    }
    if (obs.length > 0) return obs;
  }

  // Generic OpenAI-style / Custom / OpenRouter 429 headers
  const reqLimit = toNum(h['x-ratelimit-limit-requests'] ?? h['x-ratelimit-limit']);
  const reqRem = toNum(h['x-ratelimit-remaining-requests'] ?? h['x-ratelimit-remaining']);
  const reqResetRaw = h['x-ratelimit-reset-requests'] ?? h['x-ratelimit-reset'];
  const reqResetMs = parseResetValueToMs(reqResetRaw, nowMs);
  if (reqLimit !== null || reqRem !== null) {
    const inferred = meta.profile === 'openrouter' ? 'day' : inferWindowFromResetMs(reqResetMs);
    obs.push({
      dimension: 'requests',
      window: inferred,
      resetRule: meta.profile === 'openrouter' ? 'utc_midnight' : 'header',
      limit: reqLimit,
      remaining: reqRem,
      resetsAt: reqResetMs !== null ? new Date(nowMs + reqResetMs).toISOString() : null,
      source: 'provider_live',
      inferredWindow: meta.profile !== 'openrouter',
    });
  }

  const tokLimit = toNum(h['x-ratelimit-limit-tokens']);
  const tokRem = toNum(h['x-ratelimit-remaining-tokens']);
  const tokResetMs = parseResetValueToMs(h['x-ratelimit-reset-tokens'], nowMs);
  if (tokLimit !== null || tokRem !== null) {
    obs.push({
      dimension: 'tokens_total',
      window: inferWindowFromResetMs(tokResetMs),
      resetRule: 'header',
      limit: tokLimit,
      remaining: tokRem,
      resetsAt: tokResetMs !== null ? new Date(nowMs + tokResetMs).toISOString() : null,
      source: 'provider_live',
      inferredWindow: true,
    });
  }

  return obs;
}

/**
 * Defensive Zod schema for OpenRouter `GET /api/v1/key` (§4 & §5.5).
 * Reads `limit`, `limit_remaining`, `limit_reset`, `usage`, `usage_daily`, `is_free_tier`,
 * and optional `free_model_daily_requests` / account owner identifier when present.
 */
const openRouterKeyResponseSchema = z.object({
  data: z.object({
    label: z.string().optional(),
    usage: z.number().nonnegative().optional(),
    usage_daily: z.number().nonnegative().optional(),
    limit: z.number().nonnegative().nullable().optional(),
    limit_remaining: z.number().nonnegative().nullable().optional(),
    limit_reset: z.string().nullable().optional(),
    is_free_tier: z.boolean().optional(),
    owner: z.string().optional(),
    creator_user_id: z.string().optional(),
    free_model_daily_requests: z
      .object({
        limit: z.number().nonnegative(),
        remaining: z.number().nonnegative(),
        used: z.number().nonnegative().optional(),
      })
      .optional(),
  }),
});

export function parseOpenRouterKeyResponse(
  rawJson: unknown,
  nowMs = Date.now(),
): {
  observations: ParsedLimitObservation[];
  ownerHint: string | null;
  isFreeTier: boolean | undefined;
} {
  const parsed = openRouterKeyResponseSchema.safeParse(rawJson);
  if (!parsed.success) {
    return { observations: [], ownerHint: null, isFreeTier: undefined };
  }
  const d = parsed.data.data;
  const obs: ParsedLimitObservation[] = [];
  const ownerHint = d.creator_user_id ?? d.owner ?? null;

  if (d.limit !== undefined && d.limit !== null) {
    obs.push({
      dimension: 'money',
      window: 'month',
      resetRule: d.limit_reset ? 'header' : 'rolling',
      limit: d.limit,
      remaining: d.limit_remaining ?? Math.max(0, d.limit - (d.usage ?? 0)),
      resetsAt: d.limit_reset ? parseResetToIso(d.limit_reset, nowMs) : null,
      source: 'provider_endpoint',
      ownerHint,
      isFreeTier: d.is_free_tier,
    });
  }

  if (d.free_model_daily_requests) {
    obs.push({
      dimension: 'requests',
      window: 'day',
      resetRule: 'utc_midnight',
      limit: d.free_model_daily_requests.limit,
      remaining: d.free_model_daily_requests.remaining,
      resetsAt: null,
      source: 'provider_endpoint',
      ownerHint,
      isFreeTier: d.is_free_tier,
    });
  }

  return { observations: obs, ownerHint, isFreeTier: d.is_free_tier };
}
