import type { DatabaseSync } from 'node:sqlite';
import type { ModelCatalogEntry } from '@athanga/shared';
import type { EventBus } from '../event-bus.js';
import { getProviderProfileMeta, parseRateLimitHeaders } from './profiles.js';
import type { KeyGroupsRepo, LimitReportsRepo } from './repositories.js';
import { computeNextResetIso, computeWindowStartMs } from './time-windows.js';
import type {
  HourlyTrafficRow,
  KeyDetailsView,
  KeySummaryRow,
  KeyTier,
  KeysOverviewResponse,
  LimitBucket,
  LimitDimension,
  LimitSource,
  LimitWindow,
  ManualLimitOverride,
  ModelAccess,
  ModelCapacityView,
  ParsedLimitObservation,
  ProviderOverviewRow,
  RequestKind,
  TrafficSummaryRow,
} from './types.js';

interface InFlightReservation {
  id: string;
  keyId: string;
  providerId: string;
  model: string;
  estimatedTokensIn: number;
  kind: RequestKind;
  startedAtMs: number;
}

interface RawUsageEvent {
  keyId: string;
  providerId: string;
  model: string;
  tokensIn: number;
  tokensOut: number;
  estimated: boolean;
  kind: RequestKind;
  timestampMs: number;
}

export interface KeyMetaRow {
  id: string;
  providerId: string;
  label: string;
  last4: string;
  enabled: boolean;
  sortOrder: number;
  createdAt: string;
  groupId: string | null;
  tier: KeyTier;
  limitOverrides: ManualLimitOverride[];
}

export interface ProviderMetaRow {
  id: string;
  name: string;
  baseUrl: string;
  source: 'builtin' | 'custom';
}

export interface LimitTrackerDeps {
  readonly db: DatabaseSync;
  readonly groups: KeyGroupsRepo;
  readonly reports: LimitReportsRepo;
  readonly bus: EventBus;
  readonly listProviders: () => ProviderMetaRow[];
  readonly listKeys: () => KeyMetaRow[];
  readonly getCatalog: () => ModelCatalogEntry[];
  readonly getFreeModelsOnly: () => boolean;
  readonly now?: (() => number) | undefined;
}

export interface CandidateRankInfo {
  effectiveRequests: number | null;
  effectiveTokens: number | null;
  isProviderReported: boolean;
  groupKey: string;
  skip: boolean;
}

function makeReportKey(
  scopeType: 'key' | 'group',
  scopeId: string,
  model: string,
  dimension: LimitDimension,
  window: LimitWindow,
): string {
  return `${scopeType}:${scopeId}:${model}:${dimension}:${window}`;
}

function classifyModelAccess(providerId: string, modelId: string): ModelAccess {
  if (providerId.toLowerCase() === 'openrouter' && modelId.endsWith(':free')) {
    return 'free';
  }
  if (providerId.toLowerCase() === 'groq') {
    return 'free';
  }
  return 'unknown';
}

/**
 * Live counting & limit reconciliation engine (`AC-1`, `LimitTracker`).
 * - Tracks rolling per-second/per-minute and fixed UTC/Pacific DST-aware windows.
 * - Reserves capacity while requests are in flight so parallel calls cannot overspend.
 * - Stores provider readings in `limit_reports` and computes `drift` vs local count.
 * - Rebuilds counts from `usage` on startup; handles clock jumps > 1 minute safely.
 * - Never exposes full secret keys; throttles `keys` stream events to 1/s per key.
 */
export class LimitTracker {
  private readonly now: () => number;
  private lastTickMs: number;
  private readonly usageEvents: RawUsageEvent[] = [];
  private readonly inFlight = new Map<string, InFlightReservation>();
  private readonly coolingUntil = new Map<string, { untilMs: number; reason: string }>();
  private readonly lastErrorByKey = new Map<string, string>();
  private readonly lastUsedByKey = new Map<string, string>();
  private readonly tokenRatioByModel = new Map<string, number>();
  private readonly ownerHintsByKey = new Map<string, string>();
  private readonly lastEmitByKey = new Map<string, number>();
  private readonly modelAccessOverrides = new Map<string, ModelAccess>();
  private readonly reportCache = new Map<
    string,
    {
      scopeType: 'key' | 'group';
      scopeId: string;
      providerId: string;
      model: string;
      dimension: LimitDimension;
      window: LimitWindow;
      limit: number | null;
      remaining: number | null;
      resetsAt: string | null;
      source: LimitSource;
      readAt: string;
      drift: number | null;
    }
  >();

  constructor(private readonly deps: LimitTrackerDeps) {
    this.now = deps.now ?? (() => Date.now());
    this.lastTickMs = this.now();
  }

  /** Records free/paid/unknown access discovered from provider `/models` responses. */
  setModelAccess(providerId: string, modelId: string, access: ModelAccess): void {
    this.modelAccessOverrides.set(`${providerId.toLowerCase()}:${modelId}`, access);
  }

  /** Returns whether a model is known to be free (used by `freeModelsOnly` router switch). */
  isModelFree(providerId: string, modelId: string): boolean {
    const override = this.modelAccessOverrides.get(`${providerId.toLowerCase()}:${modelId}`);
    if (override) {
      return override === 'free';
    }
    return classifyModelAccess(providerId, modelId) === 'free';
  }

  /** Rebuilds rolling/daily counts from `usage` + unexpired `limit_reports` on startup (§5.4). */
  rebuildFromDatabase(): void {
    this.usageEvents.length = 0;
    this.reportCache.clear();
    const nowMs = this.now();
    const sinceIso = new Date(nowMs - 48 * 3_600_000).toISOString();

    const rows = this.deps.db
      .prepare(
        `SELECT key_id, provider_id, model, input_tokens, output_tokens,
                tokens_estimated, request_kind, created_at
         FROM usage
         WHERE key_id IS NOT NULL AND created_at >= ?
         ORDER BY created_at ASC`,
      )
      .all(sinceIso) as unknown as Array<{
      key_id: string;
      provider_id: string;
      model: string;
      input_tokens: number;
      output_tokens: number;
      tokens_estimated: number;
      request_kind: RequestKind;
      created_at: string;
    }>;

    for (const r of rows) {
      this.usageEvents.push({
        keyId: r.key_id,
        providerId: r.provider_id,
        model: r.model,
        tokensIn: Number(r.input_tokens),
        tokensOut: Number(r.output_tokens),
        estimated: r.tokens_estimated === 1,
        kind: r.request_kind ?? 'chat',
        timestampMs: Date.parse(r.created_at),
      });
      this.lastUsedByKey.set(r.key_id, r.created_at);
    }

    for (const rep of this.deps.reports.listAll()) {
      const resetMs = rep.resetsAt ? Date.parse(rep.resetsAt) : null;
      if (resetMs !== null && resetMs <= nowMs) {
        continue;
      }
      const k = makeReportKey(rep.scopeType, rep.scopeId, rep.model, rep.dimension, rep.window);
      this.reportCache.set(k, {
        scopeType: rep.scopeType,
        scopeId: rep.scopeId,
        providerId: rep.providerId,
        model: rep.model,
        dimension: rep.dimension,
        window: rep.window,
        limit: rep.limitVal,
        remaining: rep.remainingVal,
        resetsAt: rep.resetsAt,
        source: rep.source,
        readAt: rep.readAt,
        drift: rep.drift,
      });
    }
  }

  private guardClockJump(): void {
    const cur = this.now();
    if (Math.abs(cur - this.lastTickMs) > 60_000) {
      // Discard short-window (< 2 min) events on clock jumps > 1 minute (§5.4).
      const cutoff = cur - 120_000;
      const kept = this.usageEvents.filter((e) => e.timestampMs < cutoff);
      this.usageEvents.length = 0;
      this.usageEvents.push(...kept);
    }
    this.lastTickMs = cur;
  }

  private emitKeyThrottled(
    keyId: string,
    type: 'bucket' | 'inflight' | 'status',
    data: Record<string, unknown>,
  ): void {
    const nowMs = this.now();
    const last = this.lastEmitByKey.get(keyId) ?? 0;
    if (type === 'bucket' && nowMs - last < 1_000) {
      return;
    }
    this.lastEmitByKey.set(keyId, nowMs);
    this.deps.bus.publish('keys', type, { keyId, ...data });
  }

  private getEffectiveScope(keyId: string): {
    scopeType: 'key' | 'group';
    scopeId: string;
    memberKeyIds: string[];
  } {
    const allKeys = this.deps.listKeys();
    const key = allKeys.find((k) => k.id === keyId);
    if (key?.groupId) {
      const grp = this.deps.groups.getById(key.groupId);
      if (grp?.confirmed) {
        const members = allKeys.filter((k) => k.groupId === grp.id).map((k) => k.id);
        return {
          scopeType: 'group',
          scopeId: grp.id,
          memberKeyIds: members.length > 0 ? members : [keyId],
        };
      }
    }
    return { scopeType: 'key', scopeId: keyId, memberKeyIds: [keyId] };
  }

  /** Event 1: `requestStarted` — increments in-flight and reserves estimated sent tokens. */
  requestStarted(input: {
    reservationId: string;
    keyId: string;
    providerId: string;
    model: string;
    estimatedTokensIn: number;
    kind?: RequestKind | undefined;
  }): void {
    this.guardClockJump();
    this.inFlight.set(input.reservationId, {
      id: input.reservationId,
      keyId: input.keyId,
      providerId: input.providerId,
      model: input.model,
      estimatedTokensIn: Math.max(0, Math.floor(input.estimatedTokensIn)),
      kind: input.kind ?? 'chat',
      startedAtMs: this.now(),
    });
    this.emitKeyThrottled(input.keyId, 'inflight', {
      requestsRunning: this.countRunningForKey(input.keyId),
    });
  }

  /** Event 2: `requestFinished` — swaps reservation for real (or `~` estimated) usage + calibrates ratio. */
  requestFinished(input: {
    reservationId: string;
    keyId: string;
    providerId: string;
    model: string;
    tokensIn: number;
    tokensOut: number;
    estimated: boolean;
    estimatedTokensIn?: number | undefined;
    kind?: RequestKind | undefined;
  }): void {
    this.guardClockJump();
    this.inFlight.delete(input.reservationId);
    const nowMs = this.now();
    this.usageEvents.push({
      keyId: input.keyId,
      providerId: input.providerId,
      model: input.model,
      tokensIn: Math.max(0, Math.floor(input.tokensIn)),
      tokensOut: Math.max(0, Math.floor(input.tokensOut)),
      estimated: input.estimated,
      kind: input.kind ?? 'chat',
      timestampMs: nowMs,
    });
    this.lastUsedByKey.set(input.keyId, new Date(nowMs).toISOString());
    this.lastErrorByKey.delete(input.keyId);

    // Track real / estimated token ratio per model for future estimate calibration.
    if (
      !input.estimated &&
      input.estimatedTokensIn &&
      input.estimatedTokensIn > 0 &&
      input.tokensIn > 0
    ) {
      const obsRatio = Math.min(3, Math.max(0.3, input.tokensIn / input.estimatedTokensIn));
      const prev = this.tokenRatioByModel.get(input.model) ?? 1;
      this.tokenRatioByModel.set(input.model, Number((prev * 0.7 + obsRatio * 0.3).toFixed(3)));
    }

    this.pruneOldUsage(nowMs);
    this.emitKeyThrottled(input.keyId, 'bucket', {
      requestsRunning: this.countRunningForKey(input.keyId),
    });
  }

  /** Event 3: `requestFailed` — counts 1 request if call reached provider; skips if never left computer. */
  requestFailed(input: {
    reservationId: string;
    keyId: string;
    providerId: string;
    model: string;
    reachedProvider: boolean;
    estimatedTokensIn: number;
    estimatedTokensOut?: number | undefined;
    errorMessage: string;
    kind?: RequestKind | undefined;
  }): void {
    this.guardClockJump();
    this.inFlight.delete(input.reservationId);
    this.lastErrorByKey.set(input.keyId, input.errorMessage.slice(0, 200));
    if (input.reachedProvider) {
      const nowMs = this.now();
      this.usageEvents.push({
        keyId: input.keyId,
        providerId: input.providerId,
        model: input.model,
        tokensIn: Math.max(0, Math.floor(input.estimatedTokensIn)),
        tokensOut: Math.max(0, Math.floor(input.estimatedTokensOut ?? 0)),
        estimated: true,
        kind: input.kind ?? 'chat',
        timestampMs: nowMs,
      });
      this.lastUsedByKey.set(input.keyId, new Date(nowMs).toISOString());
      this.pruneOldUsage(nowMs);
    }
    this.emitKeyThrottled(input.keyId, 'status', { error: input.errorMessage.slice(0, 120) });
  }

  /** Event 4: `rateLimited` — empties named bucket or marks key cooling until reset time. */
  rateLimited(input: {
    keyId: string;
    providerId: string;
    model: string;
    retryAfterMs?: number | undefined;
    dimension?: LimitDimension | undefined;
    window?: LimitWindow | undefined;
    reason?: string | undefined;
  }): void {
    const nowMs = this.now();
    const waitMs = input.retryAfterMs ?? 60_000;
    const untilIso = new Date(nowMs + waitMs).toISOString();
    this.coolingUntil.set(input.keyId, {
      untilMs: nowMs + waitMs,
      reason: input.reason ?? 'rate limit reached',
    });

    if (input.dimension && input.window) {
      this.applyObservation(input.keyId, input.providerId, input.model, {
        dimension: input.dimension,
        window: input.window,
        resetRule: 'header',
        limit: null,
        remaining: 0,
        resetsAt: untilIso,
        source: 'provider_live',
      });
    }
    this.emitKeyThrottled(input.keyId, 'status', { coolingUntil: untilIso });
  }

  /** Event 5: `providerReport` — parses headers (or endpoint observations) and reconciles drift. */
  providerHeaders(
    keyId: string,
    providerId: string,
    model: string,
    headers: Record<string, string>,
  ): ParsedLimitObservation[] {
    const parsed = parseRateLimitHeaders(providerId, headers, this.now());
    for (const obs of parsed) {
      this.applyObservation(keyId, providerId, model, obs);
    }
    if (parsed.length > 0) {
      this.emitKeyThrottled(keyId, 'bucket', { updated: parsed.length });
    }
    return parsed;
  }

  applyObservation(
    keyId: string,
    providerId: string,
    model: string,
    obs: ParsedLimitObservation,
  ): void {
    const nowMs = this.now();
    const readAt = new Date(nowMs).toISOString();
    const scope = this.getEffectiveScope(keyId);
    const localUsed = this.countUsedForMembers(
      scope.memberKeyIds,
      model === '*' ? null : model,
      obs.dimension,
      obs.window,
      obs.resetRule,
      nowMs,
    );

    const providerUsed =
      obs.limit !== null && obs.remaining !== null ? Math.max(0, obs.limit - obs.remaining) : null;
    const drift = providerUsed !== null ? Number((providerUsed - localUsed).toFixed(2)) : null;
    const resetsAt = obs.resetsAt ?? computeNextResetIso(obs.window, obs.resetRule, nowMs);

    const rKey = makeReportKey(scope.scopeType, scope.scopeId, model, obs.dimension, obs.window);
    this.reportCache.set(rKey, {
      scopeType: scope.scopeType,
      scopeId: scope.scopeId,
      providerId,
      model,
      dimension: obs.dimension,
      window: obs.window,
      limit: obs.limit,
      remaining: obs.remaining,
      resetsAt,
      source: obs.source,
      readAt,
      drift,
    });
    this.deps.reports.upsert({
      scopeType: scope.scopeType,
      scopeId: scope.scopeId,
      providerId,
      model,
      dimension: obs.dimension,
      window: obs.window,
      limitVal: obs.limit,
      remainingVal: obs.remaining,
      resetsAt,
      source: obs.source,
      readAt,
      drift,
    });

    // Auto-detect shared OpenRouter account owner -> propose group (confirmed: false per Q6).
    if (obs.ownerHint) {
      this.ownerHintsByKey.set(keyId, obs.ownerHint);
      this.maybeProposeGroupByOwner(providerId, keyId, obs.ownerHint);
    }
  }

  private maybeProposeGroupByOwner(providerId: string, keyId: string, ownerHint: string): void {
    const keys = this.deps.listKeys().filter((k) => k.providerId === providerId);
    const matches = keys.filter((k) => this.ownerHintsByKey.get(k.id) === ownerHint);
    if (matches.length < 2) return;
    const existing = this.deps.groups
      .listByProvider(providerId)
      .find((g) => g.ownerHint === ownerHint);
    if (existing) return;
    const grp = this.deps.groups.create({
      providerId,
      label: `Proposed shared group (${matches.length} keys)`,
      ownerHint,
      origin: 'auto',
      confirmed: false, // Q6: propose for confirmation, never silent!
    });
    void grp;
  }

  private pruneOldUsage(nowMs: number): void {
    const cutoff = nowMs - 48 * 3_600_000;
    while (this.usageEvents.length > 0 && (this.usageEvents[0]?.timestampMs ?? 0) < cutoff) {
      this.usageEvents.shift();
    }
  }

  countRunningForKey(keyId: string): number {
    let n = 0;
    for (const r of this.inFlight.values()) {
      if (r.keyId === keyId) n += 1;
    }
    return n;
  }

  getTokenCalibrationRatio(model: string): number {
    return this.tokenRatioByModel.get(model) ?? 1;
  }

  private countUsedForMembers(
    memberKeyIds: readonly string[],
    modelFilter: string | null,
    dimension: LimitDimension,
    window: LimitWindow,
    resetRule: 'header' | 'utc_midnight' | 'pacific_midnight' | 'rolling',
    nowMs: number,
  ): number {
    const memberSet = new Set(memberKeyIds);
    const startMs = computeWindowStartMs(window, resetRule, nowMs);
    let total = 0;

    for (const ev of this.usageEvents) {
      if (!memberSet.has(ev.keyId) || ev.timestampMs < startMs) continue;
      if (modelFilter && ev.model !== modelFilter) continue;
      if (dimension === 'requests') total += 1;
      else if (dimension === 'tokens_in') total += ev.tokensIn;
      else if (dimension === 'tokens_out') total += ev.tokensOut;
      else if (dimension === 'tokens_total') total += ev.tokensIn + ev.tokensOut;
    }

    // Include active in-flight reservations so parallel calls cannot overspend (§5.3).
    for (const inf of this.inFlight.values()) {
      if (!memberSet.has(inf.keyId)) continue;
      if (modelFilter && inf.model !== modelFilter) continue;
      if (dimension === 'requests') total += 1;
      else if (dimension === 'tokens_in' || dimension === 'tokens_total') {
        total += inf.estimatedTokensIn;
      }
    }
    return total;
  }

  /** Builds effective buckets for a key (provider reading > manual override > catalog/local). */
  getBucketsForKey(key: KeyMetaRow, modelFilter?: string): LimitBucket[] {
    const nowMs = this.now();
    const meta = getProviderProfileMeta(key.providerId);
    const scope = this.getEffectiveScope(key.id);
    const buckets: LimitBucket[] = [];
    const seen = new Set<string>();

    // 1. Live / endpoint provider readings (highest trust).
    for (const rep of this.reportCache.values()) {
      if (rep.scopeType !== scope.scopeType || rep.scopeId !== scope.scopeId) continue;
      if (modelFilter && rep.model !== '*' && rep.model !== modelFilter) continue;
      const resetMs = rep.resetsAt ? Date.parse(rep.resetsAt) : null;
      const expired = resetMs !== null && resetMs <= nowMs;
      const used = this.countUsedForMembers(
        scope.memberKeyIds,
        rep.model === '*' ? null : rep.model,
        rep.dimension,
        rep.window,
        meta.defaultResetRule,
        nowMs,
      );
      const effectiveRem = expired
        ? rep.limit
        : rep.remaining !== null
          ? Math.max(0, rep.remaining)
          : rep.limit !== null
            ? Math.max(0, rep.limit - used)
            : null;
      const sig = `${rep.model}:${rep.dimension}:${rep.window}`;
      seen.add(sig);
      buckets.push({
        scopeType: rep.scopeType,
        scopeId: rep.scopeId,
        providerId: key.providerId,
        model: rep.model,
        dimension: rep.dimension,
        window: rep.window,
        windowKind: meta.defaultResetRule === 'rolling' ? 'rolling' : 'fixed',
        resetRule: meta.defaultResetRule,
        limit: rep.limit,
        used:
          rep.limit !== null && effectiveRem !== null
            ? Math.max(0, rep.limit - effectiveRem)
            : used,
        remaining: effectiveRem,
        resetsAt: rep.resetsAt,
        source: rep.source,
        readAt: rep.readAt,
        drift: rep.drift,
      });
    }

    // 2. Manual user overrides (`Set by you`, used when no provider reading exists).
    for (const ov of key.limitOverrides) {
      if (modelFilter && ov.model !== '*' && ov.model !== modelFilter) continue;
      const sig = `${ov.model}:${ov.dimension}:${ov.window}`;
      if (seen.has(sig)) continue;
      seen.add(sig);
      const used = this.countUsedForMembers(
        scope.memberKeyIds,
        ov.model === '*' ? null : ov.model,
        ov.dimension,
        ov.window,
        meta.defaultResetRule,
        nowMs,
      );
      buckets.push({
        scopeType: scope.scopeType,
        scopeId: scope.scopeId,
        providerId: key.providerId,
        model: ov.model,
        dimension: ov.dimension,
        window: ov.window,
        windowKind: meta.defaultResetRule === 'rolling' ? 'rolling' : 'fixed',
        resetRule: meta.defaultResetRule,
        limit: ov.limit,
        used,
        remaining: Math.max(0, ov.limit - used),
        resetsAt: computeNextResetIso(ov.window, meta.defaultResetRule, nowMs),
        source: 'user',
        readAt: null,
        drift: null,
      });
    }

    // 3. OpenRouter free-model local 20 RPM platform limit (§5.5).
    if (key.providerId.toLowerCase() === 'openrouter' && !seen.has('*:requests:minute')) {
      const used = this.countUsedForMembers(
        scope.memberKeyIds,
        null,
        'requests',
        'minute',
        'rolling',
        nowMs,
      );
      buckets.push({
        scopeType: scope.scopeType,
        scopeId: scope.scopeId,
        providerId: key.providerId,
        model: '*',
        dimension: 'requests',
        window: 'minute',
        windowKind: 'rolling',
        resetRule: 'rolling',
        limit: 20,
        used,
        remaining: Math.max(0, 20 - used),
        resetsAt: computeNextResetIso('minute', 'rolling', nowMs),
        source: 'counted',
        readAt: null,
        drift: null,
      });
    }

    return buckets;
  }

  /**
   * Computes router ranking metadata per §5.9:
   * - Estimates discounted to 90%.
   * - Skip keys at `0` requests or below `estimatedTokensIn`.
   * - Shared confirmed group counted once.
   */
  rankCandidate(keyId: string, model: string, estimatedTokensIn: number): CandidateRankInfo {
    const key = this.deps.listKeys().find((k) => k.id === keyId);
    if (!key || !key.enabled) {
      return {
        effectiveRequests: 0,
        effectiveTokens: 0,
        isProviderReported: false,
        groupKey: keyId,
        skip: true,
      };
    }
    const cool = this.coolingUntil.get(keyId);
    if (cool && cool.untilMs > this.now()) {
      return {
        effectiveRequests: 0,
        effectiveTokens: 0,
        isProviderReported: true,
        groupKey: keyId,
        skip: true,
      };
    }

    const scope = this.getEffectiveScope(keyId);
    const buckets = this.getBucketsForKey(key, model);
    let minReq: number | null = null;
    let minTok: number | null = null;
    let hasProvider = false;

    for (const b of buckets) {
      if (b.remaining === null) continue;
      const isProv = b.source === 'provider_live' || b.source === 'provider_endpoint';
      if (isProv) hasProvider = true;
      const eff = isProv ? b.remaining : Math.floor(b.remaining * 0.9);
      if (b.dimension === 'requests') {
        minReq = minReq === null ? eff : Math.min(minReq, eff);
      } else if (b.dimension === 'tokens_total' || b.dimension === 'tokens_in') {
        minTok = minTok === null ? eff : Math.min(minTok, eff);
      }
    }

    const skip =
      (minReq !== null && minReq <= 0) ||
      (minTok !== null && minTok < Math.max(1, estimatedTokensIn));

    return {
      effectiveRequests: minReq,
      effectiveTokens: minTok,
      isProviderReported: hasProvider,
      groupKey: `${scope.scopeType}:${scope.scopeId}`,
      skip,
    };
  }

  private summarizeTraffic(
    keyId: string,
    sinceMs: number,
    kindFilter?: RequestKind,
  ): TrafficSummaryRow {
    let requests = 0;
    let tokensIn = 0;
    let tokensOut = 0;
    let estimatedCount = 0;
    for (const ev of this.usageEvents) {
      if (ev.keyId !== keyId || ev.timestampMs < sinceMs) continue;
      if (kindFilter && ev.kind !== kindFilter) continue;
      requests += 1;
      tokensIn += ev.tokensIn;
      tokensOut += ev.tokensOut;
      if (ev.estimated) estimatedCount += 1;
    }
    return { requests, tokensIn, tokensOut, estimatedCount };
  }

  private buildHourly24h(keyId: string, nowMs: number): HourlyTrafficRow[] {
    const out: HourlyTrafficRow[] = [];
    const topHour = new Date(nowMs);
    topHour.setUTCMinutes(0, 0, 0);
    for (let i = 23; i >= 0; i -= 1) {
      const start = topHour.getTime() - i * 3_600_000;
      const end = start + 3_600_000;
      let requests = 0;
      let tokensIn = 0;
      let tokensOut = 0;
      let estimatedCount = 0;
      for (const ev of this.usageEvents) {
        if (ev.keyId === keyId && ev.timestampMs >= start && ev.timestampMs < end) {
          requests += 1;
          tokensIn += ev.tokensIn;
          tokensOut += ev.tokensOut;
          if (ev.estimated) estimatedCount += 1;
        }
      }
      out.push({
        hourIso: new Date(start).toISOString(),
        requests,
        tokensIn,
        tokensOut,
        estimatedCount,
      });
    }
    return out;
  }

  private formatKeySummary(key: KeyMetaRow, nowMs: number): KeySummaryRow {
    const buckets = this.getBucketsForKey(key);
    const cool = this.coolingUntil.get(key.id);
    const isCooling = Boolean(cool && cool.untilMs > nowMs);
    const tightest = buckets
      .filter((b) => b.remaining !== null)
      .sort((a, b) => (a.remaining ?? Infinity) - (b.remaining ?? Infinity))[0];

    const todayMeta = getProviderProfileMeta(key.providerId);
    const todayStart = computeWindowStartMs('day', todayMeta.defaultResetRule, nowMs);
    const todayTraffic = this.summarizeTraffic(key.id, todayStart);

    let status = 'ready';
    if (!key.enabled) status = 'off';
    else if (isCooling)
      status = `cooling (until ${new Date(cool!.untilMs).toISOString().slice(11, 16)})`;
    else if (tightest && tightest.remaining === 0) {
      status = `limit reached${tightest.resetsAt ? ` (resets ${tightest.resetsAt.slice(11, 16)} UTC)` : ''}`;
    } else if (!tightest) {
      status = 'unknown limits';
    }

    const leftNowLabel = tightest
      ? `${tightest.source === 'counted' ? '~' : ''}${tightest.remaining} ${tightest.dimension} / ${tightest.window}`
      : `No limit known (used today: ${todayTraffic.requests})`;

    const numbersFrom = tightest
      ? tightest.source === 'provider_live'
        ? 'provider, live'
        : tightest.source === 'provider_endpoint'
          ? 'provider, checked'
          : tightest.source === 'user'
            ? 'set by you'
            : 'counted by Athanga'
      : 'unknown';

    const grp = key.groupId ? this.deps.groups.getById(key.groupId) : null;
    return {
      id: key.id,
      providerId: key.providerId,
      label: key.label,
      last4: key.last4,
      order: key.sortOrder,
      enabled: key.enabled,
      addedAt: key.createdAt,
      groupId: grp?.id ?? null,
      groupLabel: grp?.label ?? null,
      tier: key.tier,
      status,
      leftNowLabel,
      numbersFrom,
      requestsRunning: this.countRunningForKey(key.id),
      lastUsedAt: this.lastUsedByKey.get(key.id) ?? null,
      lastError: this.lastErrorByKey.get(key.id) ?? null,
    };
  }

  getOverview(): KeysOverviewResponse {
    const nowMs = this.now();
    const providers = this.deps.listProviders();
    const allKeys = this.deps.listKeys();
    const hourAgo = nowMs - 3_600_000;

    let totalActive = 0;
    let totalReqHour = 0;
    const providerRows: ProviderOverviewRow[] = providers.map((prov) => {
      const pKeys = allKeys.filter((k) => k.providerId === prov.id);
      const summaries = pKeys.map((k) => this.formatKeySummary(k, nowMs));
      const activeCount = summaries.filter(
        (s) => s.enabled && !s.status.startsWith('cooling') && !s.status.startsWith('auth'),
      ).length;
      totalActive += activeCount;

      const reqHour = pKeys.reduce(
        (acc, k) => acc + this.summarizeTraffic(k.id, hourAgo).requests,
        0,
      );
      totalReqHour += reqHour;

      // Sum capacity across GROUPS (never double-counting shared keys, §5.8!).
      const seenGroups = new Set<string>();
      let summedRemaining: number | null = null;
      let anyEstimated = false;
      for (const k of pKeys) {
        const sc = this.getEffectiveScope(k.id);
        const gKey = `${sc.scopeType}:${sc.scopeId}`;
        if (seenGroups.has(gKey)) continue;
        seenGroups.add(gKey);
        const reqDay = this.getBucketsForKey(k).find(
          (b) => b.dimension === 'requests' && b.remaining !== null,
        );
        if (reqDay && reqDay.remaining !== null) {
          summedRemaining = (summedRemaining ?? 0) + reqDay.remaining;
          if (reqDay.source === 'counted') anyEstimated = true;
        }
      }

      const coolingCount = summaries.filter((s) => s.status.startsWith('cooling')).length;
      const meta = getProviderProfileMeta(prov.id);
      const todayUsed = pKeys.reduce(
        (acc, k) =>
          acc +
          this.summarizeTraffic(k.id, computeWindowStartMs('day', meta.defaultResetRule, nowMs))
            .requests,
        0,
      );

      const leftNowLabel =
        summedRemaining !== null
          ? `${anyEstimated ? '~' : ''}${summedRemaining} requests left`
          : `No limit known (used today: ${todayUsed})`;

      const status =
        pKeys.length === 0
          ? 'no keys'
          : coolingCount > 0
            ? `${coolingCount} key cooling`
            : activeCount > 0
              ? 'ready'
              : 'off';

      const proposedGroups = this.deps.groups
        .listByProvider(prov.id)
        .filter((g) => !g.confirmed)
        .map((g) => ({
          groupId: g.id,
          label: g.label,
          keyIds: pKeys
            .filter((k) => this.ownerHintsByKey.get(k.id) === g.ownerHint)
            .map((k) => k.id),
          reason: 'Provider reported the same account owner.',
        }));

      return {
        providerId: prov.id,
        name: prov.name,
        source: prov.source,
        baseUrl: prov.baseUrl,
        termsUrl: meta.termsUrl,
        limitProfile: meta.profile,
        activeKeys: activeCount,
        totalKeys: pKeys.length,
        leftNowLabel,
        status,
        requestsLastHour: reqHour,
        keys: summaries,
        proposedGroups,
      };
    });

    return {
      activeKeys: totalActive,
      totalKeys: allKeys.length,
      providersCount: providers.length,
      requestsLastHour: totalReqHour,
      freeModelsOnly: this.deps.getFreeModelsOnly(),
      providers: providerRows,
    };
  }

  getDetails(keyId: string): KeyDetailsView | null {
    const key = this.deps.listKeys().find((k) => k.id === keyId);
    if (!key) return null;
    const nowMs = this.now();
    const prov = this.deps.listProviders().find((p) => p.id === key.providerId);
    const meta = getProviderProfileMeta(key.providerId);
    const summary = this.formatKeySummary(key, nowMs);
    const buckets = this.getBucketsForKey(key);
    const todayStart = computeWindowStartMs('day', meta.defaultResetRule, nowMs);

    const groupMembers = key.groupId
      ? this.deps
          .listKeys()
          .filter((k) => k.groupId === key.groupId)
          .map((k) => ({ id: k.id, label: k.label, last4: k.last4 }))
      : [];

    const catalogModels = this.deps
      .getCatalog()
      .filter((m) => m.provider.toLowerCase() === key.providerId.toLowerCase());

    const models: ModelCapacityView[] = catalogModels.map((m) => {
      const mBuckets = this.getBucketsForKey(key, m.model);
      const findRem = (dim: LimitDimension, win: LimitWindow) =>
        mBuckets.find((b) => b.dimension === dim && b.window === win)?.remaining ?? null;
      const todayMod = this.usageEvents.filter(
        (ev) => ev.keyId === key.id && ev.model === m.model && ev.timestampMs >= todayStart,
      );
      return {
        model: m.model,
        name: m.name,
        access:
          this.modelAccessOverrides.get(`${key.providerId.toLowerCase()}:${m.model}`) ??
          classifyModelAccess(key.providerId, m.model),
        contextTokens: m.contextTokens,
        rpmLeft: findRem('requests', 'minute'),
        tpmLeft: findRem('tokens_total', 'minute'),
        tpdLeft: findRem('tokens_total', 'day'),
        todayTokensIn: todayMod.reduce((a, b) => a + b.tokensIn, 0),
        todayTokensOut: todayMod.reduce((a, b) => a + b.tokensOut, 0),
        todayRequests: todayMod.length,
      };
    });

    const latestRead = buckets
      .map((b) => b.readAt)
      .filter((v): v is string => Boolean(v))
      .sort()
      .pop();

    return {
      key: summary,
      providerName: prov?.name ?? key.providerId,
      termsUrl: meta.termsUrl,
      limitProfile: meta.profile,
      groupMembers,
      buckets,
      trafficLastHour: this.summarizeTraffic(key.id, nowMs - 3_600_000),
      trafficToday: this.summarizeTraffic(key.id, todayStart),
      trafficAutocompleteToday: this.summarizeTraffic(key.id, todayStart, 'completion'),
      hourlyLast24h: this.buildHourly24h(key.id, nowMs),
      modelsAvailable: models.length,
      modelsFree: models.filter((m) => m.access === 'free').length,
      models,
      manualOverrides: key.limitOverrides,
      lastReadAt: latestRead ?? null,
    };
  }
}
