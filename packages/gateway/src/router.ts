import { backoffDelayMs, newId } from '@athanga/shared';
import { ModelCatalog, meetsTaskQuality } from './catalog.js';
import { createDecoderForProvider, getDialect } from './dialects/index.js';
import { validateProviderBaseUrl } from './registry.js';
import {
  ProviderHttpError,
  ProviderTimeoutError,
  StreamInterruptedError,
  streamSse,
} from './sse.js';
import { parseAndValidateToolCall } from './tool-repair.js';
import type {
  CanonicalRequest,
  ChatOptions,
  CompleteOptions,
  GatewayDependencies,
  GatewayEvent,
  GatewayRuntimeConfig,
  GatewayStatusEntry,
  KeyEntry,
  ModelCatalogEntry,
  ProviderConfig,
  RateLimitHeaders,
} from './types.js';

const DEFAULT_FIRST_BYTE_TIMEOUT_MS = 20_000;
const DEFAULT_STALL_TIMEOUT_MS = 15_000;
const DEFAULT_MAX_TOTAL_WAIT_MS = 5 * 60_000;
const DEFAULT_RETRY_BASE_MS = 1_000;
const DEFAULT_RETRY_MAX_MS = 4_000;
const DEFAULT_RETRIES = 3;
const DEFAULT_AUTH_PAUSE_MS = 15 * 60_000;
const DEFAULT_CIRCUIT_COOLDOWN_MS = 3 * 60_000;
const DEFAULT_COMPLETE_TIMEOUT_MS = 2_000;

interface Candidate {
  key: KeyEntry;
  provider: ProviderConfig;
  model: ModelCatalogEntry;
  remainingRequests: number | null;
  remainingTokens: number | null;
  limitSource: 'reported' | 'estimated' | 'unknown';
  groupKey: string;
}

function estimateCanonicalTokens(req: CanonicalRequest): number {
  const sysChars = req.system?.length ?? 0;
  let msgChars = 0;
  for (const m of req.messages) {
    for (const p of m.parts) {
      if (p.type === 'text') msgChars += p.text.length;
      else if (p.type === 'toolResult') msgChars += p.content.length;
      else if (p.type === 'toolCall') msgChars += JSON.stringify(p.input ?? {}).length;
    }
  }
  return Math.max(1, Math.ceil((sysChars + msgChars) / 4));
}

function extractOpenRouterBodyHeaders(body: string): Record<string, string> | null {
  try {
    const parsed = JSON.parse(body) as { error?: { metadata?: { headers?: unknown } } };
    const raw = parsed?.error?.metadata?.headers;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
      if (typeof v === 'string' || typeof v === 'number') {
        out[k.toLowerCase()] = String(v);
      }
    }
    return Object.keys(out).length > 0 ? out : null;
  } catch {
    return null;
  }
}

interface KeyHealth {
  authPausedUntil: number;
  coolingUntil: number;
  reportedRequests: number | null;
  reportedTokens: number | null;
  reportedAt: number;
}

function defaultWait(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    const err = new Error('Cancelled');
    err.name = 'AbortError';
    return Promise.reject(err);
  }
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      const err = new Error('Cancelled');
      err.name = 'AbortError';
      reject(err);
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function isContextTooLargeError(err: unknown): boolean {
  return (
    typeof err === 'object' &&
    err !== null &&
    'code' in err &&
    (err as { code?: unknown }).code === 'CONTEXT_TOO_LARGE'
  );
}

function matchesModelSpec(entry: ModelCatalogEntry, spec: string): boolean {
  return entry.model === spec || `${entry.provider}/${entry.model}` === spec;
}

function classifyOutcome(err: unknown): {
  outcome: string;
  reason: string;
  isAuthError: boolean;
  isRateLimit: boolean;
  retryAfterMs?: number | undefined;
} {
  if (err instanceof ProviderHttpError) {
    if (err.status === 401 || err.status === 403) {
      return {
        outcome: 'auth_error',
        reason: `HTTP ${err.status}`,
        isAuthError: true,
        isRateLimit: false,
      };
    }
    if (err.status === 429) {
      return {
        outcome: 'rate_limit',
        reason: 'HTTP 429',
        isAuthError: false,
        isRateLimit: true,
        retryAfterMs: err.rateLimits.retryAfterMs,
      };
    }
    return {
      outcome: 'error',
      reason: `HTTP ${err.status}`,
      isAuthError: false,
      isRateLimit: false,
    };
  }
  if (err instanceof ProviderTimeoutError) {
    return {
      outcome: 'timeout',
      reason: `${err.phase}_timeout`,
      isAuthError: false,
      isRateLimit: false,
    };
  }
  if (err instanceof StreamInterruptedError) {
    return {
      outcome: 'stream_cut',
      reason: 'stream_interrupted',
      isAuthError: false,
      isRateLimit: false,
    };
  }
  return {
    outcome: 'error',
    reason: err instanceof Error ? err.message : String(err),
    isAuthError: false,
    isRateLimit: false,
  };
}

/**
 * Single gateway talking to all AI providers through the 3-layer Dialect architecture.
 * Enforces CR-002 (3 retries per failure type including daily limits), temporary `auth_paused`
 * (never permanently disables keys), mid-stream `reset` restarts, quota-aware failover,
 * `maxTotalWait`, `jsonrepair` + `ajv` tool-call repair, `usage` logging, and FIM `complete()`.
 */
export class ModelGateway {
  readonly catalog: ModelCatalog;
  private readonly deps: GatewayDependencies;
  private readonly health = new Map<string, KeyHealth>();

  private firstByteTimeoutMs: number;
  private stallTimeoutMs: number;
  private maxTotalWaitMs: number;
  private readonly retryBaseMs: number;
  private readonly retryMaxMs: number;
  private retries: number;
  private readonly authPauseMs: number;
  private readonly circuitCooldownMs: number;
  private readonly completeTimeoutMs: number;
  private priorityModels: Partial<Record<import('./types.js').TaskClass, string>>;
  private readonly now: () => number;
  private readonly fetchImpl: typeof fetch;
  private readonly waitFn: (ms: number, signal?: AbortSignal) => Promise<void>;

  constructor(deps: GatewayDependencies, catalog: ModelCatalog = new ModelCatalog()) {
    this.deps = deps;
    this.catalog = catalog;
    this.firstByteTimeoutMs = deps.firstByteTimeoutMs ?? DEFAULT_FIRST_BYTE_TIMEOUT_MS;
    this.stallTimeoutMs = deps.stallTimeoutMs ?? DEFAULT_STALL_TIMEOUT_MS;
    this.maxTotalWaitMs = deps.maxTotalWaitMs ?? DEFAULT_MAX_TOTAL_WAIT_MS;
    this.retryBaseMs = deps.retryBaseMs ?? DEFAULT_RETRY_BASE_MS;
    this.retryMaxMs = deps.retryMaxMs ?? DEFAULT_RETRY_MAX_MS;
    this.retries = deps.retries ?? DEFAULT_RETRIES;
    this.authPauseMs = deps.authPauseMs ?? DEFAULT_AUTH_PAUSE_MS;
    this.circuitCooldownMs = deps.circuitCooldownMs ?? DEFAULT_CIRCUIT_COOLDOWN_MS;
    this.completeTimeoutMs = deps.completeTimeoutMs ?? DEFAULT_COMPLETE_TIMEOUT_MS;
    this.now = deps.now ?? (() => Date.now());
    this.priorityModels = { ...(deps.priorityModels ?? {}) };
    this.fetchImpl = deps.fetchImpl ?? fetch;
    this.waitFn = deps.waitFn ?? defaultWait;
  }

  /** Clears temporary `auth_paused` and circuit cooldown for a key (e.g. after successful Test/edit). */
  clearKeyPause(keyId: string): void {
    const h = this.health.get(keyId);
    if (h) {
      h.authPausedUntil = 0;
      h.coolingUntil = 0;
    }
  }

  /** Returns the current live gateway runtime config. */
  getRuntimeConfig(): GatewayRuntimeConfig {
    return {
      priorityModels: { ...this.priorityModels },
      retries: this.retries,
      firstByteTimeoutMs: this.firstByteTimeoutMs,
      stallTimeoutMs: this.stallTimeoutMs,
      maxTotalWaitMs: this.maxTotalWaitMs,
    };
  }

  /** Updates retries, timeouts, and priority models live without restarting Core. */
  updateRuntimeConfig(partial: Partial<GatewayRuntimeConfig>): GatewayRuntimeConfig {
    if (partial.priorityModels !== undefined) {
      this.priorityModels = { ...partial.priorityModels };
    }
    if (partial.retries !== undefined) {
      this.retries = partial.retries;
    }
    if (partial.firstByteTimeoutMs !== undefined) {
      this.firstByteTimeoutMs = partial.firstByteTimeoutMs;
    }
    if (partial.stallTimeoutMs !== undefined) {
      this.stallTimeoutMs = partial.stallTimeoutMs;
    }
    if (partial.maxTotalWaitMs !== undefined) {
      this.maxTotalWaitMs = partial.maxTotalWaitMs;
    }
    return this.getRuntimeConfig();
  }

  /** Returns live per-key state, remaining quota (reported or estimated), and cooldown end (F-09). */
  status(): GatewayStatusEntry[] {
    const now = this.now();
    const usageToday = this.getUsageTodayMap(now);
    return this.deps.listKeys().map((key) => {
      const h = this.health.get(key.id);
      let state: GatewayStatusEntry['state'] = 'ready';
      let cooldownUntil: string | null = null;
      if (!key.enabled) {
        state = 'disabled';
      } else if (h && h.authPausedUntil > now) {
        state = 'auth_paused';
        cooldownUntil = new Date(h.authPausedUntil).toISOString();
      } else if (h && h.coolingUntil > now) {
        state = 'cooling';
        cooldownUntil = new Date(h.coolingUntil).toISOString();
      }

      const remaining = this.computeRemaining(key, undefined, usageToday.get(key.id));
      const ranked = this.deps.limitTracker?.rankCandidate(key.id, '*', 1);
      return {
        keyId: key.id,
        providerId: key.providerId,
        label: key.label,
        last4: key.last4,
        purposes: key.purposes,
        state,
        remainingRequests: ranked ? ranked.effectiveRequests : remaining.requests,
        remainingTokens: ranked ? ranked.effectiveTokens : remaining.tokens,
        limitSource: ranked
          ? ranked.isProviderReported
            ? 'reported'
            : ranked.effectiveRequests !== null || ranked.effectiveTokens !== null
              ? 'estimated'
              : 'unknown'
          : remaining.source,
        cooldownUntil,
      };
    });
  }

  /** Streams a chat completion with automatic retries, failover, reset, and tool-call repair. */
  async *chat(options: ChatOptions): AsyncIterable<GatewayEvent> {
    const startedAt = this.now();
    const deadline = startedAt + this.maxTotalWaitMs;
    const candidates = this.buildCandidates(options);

    if (candidates.length === 0) {
      yield {
        type: 'error',
        code: 'ALL_PROVIDERS_FAILED',
        message: `No eligible keys/models available for task "${options.task}".`,
      };
      return;
    }

    const tried: string[] = [];
    const remaining = [...candidates];
    let lastLabel: string | null = null;
    let lastTooLargeMessage: string | null = null;
    let sawContextTooLarge = false;
    let sawProviderFailure = false;

    while (remaining.length > 0) {
      const candidate = remaining.shift()!;
      if (options.signal?.aborted) {
        yield { type: 'error', code: 'CANCELLED', message: 'Request cancelled' };
        return;
      }
      if (this.now() >= deadline) {
        break;
      }

      const label = `${candidate.provider.id}/${candidate.model.model}`;
      if (lastLabel && lastLabel !== label) {
        yield { type: 'switched', from: lastLabel, to: label };
      }
      lastLabel = label;

      let apiKey: string;
      try {
        apiKey = await this.deps.getSecret(candidate.key.id);
      } catch {
        sawProviderFailure = true;
        tried.push(`${label} (vault unavailable)`);
        continue;
      }

      // Enforce https:// (or loopback strictly in test mode) before transmitting key.
      try {
        validateProviderBaseUrl(candidate.provider.baseUrl, this.deps.allowLoopbackForTests);
      } catch {
        sawProviderFailure = true;
        tried.push(`${label} (insecure URL rejected)`);
        continue;
      }

      let candidateFailed = false;
      let lastOutcome = 'error';

      for (let attempt = 1; attempt <= this.retries + 1; attempt += 1) {
        if (options.signal?.aborted) {
          yield { type: 'error', code: 'CANCELLED', message: 'Request cancelled' };
          return;
        }
        if (this.now() >= deadline) {
          candidateFailed = true;
          sawProviderFailure = true;
          lastOutcome = 'max_total_wait';
          break;
        }

        const attemptStart = this.now();
        let emittedPartial = false;
        let streamedChars = 0;
        let inputTokens = 0;
        let outputTokens = 0;
        let reachedProvider = false;
        const rawToolCalls: Array<{
          id: string;
          name: string;
          rawArguments: string;
          providerMeta?: Record<string, unknown> | undefined;
        }> = [];
        let streamError: Error | null = null;
        let sawDone = false;

        let canonicalReq: CanonicalRequest;
        try {
          canonicalReq = await options.build(candidate.model);
        } catch (buildErr) {
          if (isContextTooLargeError(buildErr)) {
            // Skip retries and do NOT pause the key; prefer larger-context candidates next.
            sawContextTooLarge = true;
            lastTooLargeMessage =
              buildErr instanceof Error
                ? buildErr.message
                : 'Latest message exceeds model context window';
            const minTokens = candidate.model.contextTokens;
            const larger = remaining.filter((c) => c.model.contextTokens > minTokens);
            const others = remaining.filter((c) => c.model.contextTokens <= minTokens);
            remaining.length = 0;
            remaining.push(...larger, ...others);
            tried.push(`${label} (context too large)`);
            break;
          }
          sawProviderFailure = true;
          candidateFailed = true;
          lastOutcome = buildErr instanceof Error ? buildErr.message : String(buildErr);
          break;
        }

        const ratio =
          this.deps.limitTracker?.getTokenCalibrationRatio?.(candidate.model.model) ?? 1;
        const estimatedTokensIn = Math.max(
          1,
          Math.round(estimateCanonicalTokens(canonicalReq) * ratio),
        );
        const reservationId = newId();
        this.deps.limitTracker?.onRequestStarted({
          reservationId,
          keyId: candidate.key.id,
          providerId: candidate.provider.id,
          model: candidate.model.model,
          estimatedTokensIn,
          kind: 'chat',
        });

        yield { type: 'start', provider: candidate.provider.id, model: candidate.model.model };

        try {
          if (options.tools && options.tools.length > 0 && !canonicalReq.tools) {
            canonicalReq.tools = options.tools;
          }
          const reqWithModel: CanonicalRequest = {
            ...canonicalReq,
            model: candidate.model.model,
            stream: true,
          };

          const dialect = getDialect(candidate.provider.dialect);
          const prepared = dialect.toProviderRequest(reqWithModel, candidate.provider, apiKey);
          const decoder = createDecoderForProvider(candidate.provider);

          const remainingMs = Math.max(100, deadline - this.now());
          const firstByteTimeout = Math.min(this.firstByteTimeoutMs, remainingMs);

          for await (const sseEvent of streamSse(
            prepared.url,
            { headers: prepared.headers, body: prepared.body },
            {
              firstByteTimeoutMs: firstByteTimeout,
              stallTimeoutMs: this.stallTimeoutMs,
              signal: options.signal,
              fetchImpl: this.fetchImpl,
              onHeaders: (limits) => {
                reachedProvider = true;
                this.recordHeaders(candidate.key.id, limits);
              },
              onRawHeaders: (rawHeaders) => {
                reachedProvider = true;
                this.deps.limitTracker?.onProviderHeaders(
                  candidate.key.id,
                  candidate.provider.id,
                  candidate.model.model,
                  rawHeaders,
                );
              },
            },
          )) {
            const decoded = decoder.push(sseEvent);
            for (const ev of decoded) {
              if (ev.type === 'text') {
                emittedPartial = true;
                streamedChars += ev.delta.length;
                yield { type: 'text', delta: ev.delta };
              } else if (ev.type === 'reasoning') {
                emittedPartial = true;
                streamedChars += ev.delta.length;
                yield { type: 'reasoning', delta: ev.delta };
              } else if (ev.type === 'toolCall') {
                rawToolCalls.push(ev);
              } else if (ev.type === 'usage') {
                inputTokens = ev.inputTokens;
                outputTokens = ev.outputTokens;
              } else if (ev.type === 'error') {
                streamError = new StreamInterruptedError(ev.message);
              } else if (ev.type === 'done') {
                sawDone = true;
              }
            }
          }

          for (const ev of decoder.flush()) {
            if (ev.type === 'toolCall') {
              rawToolCalls.push(ev);
            } else if (ev.type === 'usage') {
              inputTokens = ev.inputTokens;
              outputTokens = ev.outputTokens;
            } else if (ev.type === 'done') {
              sawDone = true;
            }
          }

          if (streamError) {
            throw streamError;
          }
          if (!sawDone && !emittedPartial && rawToolCalls.length === 0) {
            throw new StreamInterruptedError('Empty response stream from provider');
          }
          if (!sawDone && emittedPartial) {
            throw new StreamInterruptedError('Stream ended unexpectedly before completion');
          }
        } catch (err) {
          const tokensEstimated = inputTokens === 0 && outputTokens === 0;
          const outEst = Math.ceil(streamedChars / 4);
          if (err instanceof ProviderHttpError) {
            reachedProvider = true;
            if (Object.keys(err.rawHeaders).length > 0) {
              this.deps.limitTracker?.onProviderHeaders(
                candidate.key.id,
                candidate.provider.id,
                candidate.model.model,
                err.rawHeaders,
              );
            }
            const bodyHeaders = extractOpenRouterBodyHeaders(err.body);
            if (bodyHeaders) {
              this.deps.limitTracker?.onProviderHeaders(
                candidate.key.id,
                candidate.provider.id,
                candidate.model.model,
                bodyHeaders,
              );
            }
          }
          if (options.signal?.aborted) {
            this.deps.limitTracker?.onRequestFailed({
              reservationId,
              keyId: candidate.key.id,
              providerId: candidate.provider.id,
              model: candidate.model.model,
              reachedProvider,
              estimatedTokensIn: inputTokens > 0 ? inputTokens : estimatedTokensIn,
              estimatedTokensOut: outputTokens > 0 ? outputTokens : outEst,
              errorMessage: 'cancelled',
              kind: 'chat',
            });
            this.recordUsageSafe(
              candidate,
              inputTokens > 0 ? inputTokens : reachedProvider ? estimatedTokensIn : 0,
              outputTokens > 0 ? outputTokens : outEst,
              attempt,
              'cancelled',
              attemptStart,
              tokensEstimated,
              'chat',
            );
            yield { type: 'error', code: 'CANCELLED', message: 'Request cancelled' };
            return;
          }

          const info = classifyOutcome(err);
          lastOutcome = info.outcome;
          this.deps.limitTracker?.onRequestFailed({
            reservationId,
            keyId: candidate.key.id,
            providerId: candidate.provider.id,
            model: candidate.model.model,
            reachedProvider,
            estimatedTokensIn: inputTokens > 0 ? inputTokens : estimatedTokensIn,
            estimatedTokensOut: outputTokens > 0 ? outputTokens : outEst,
            errorMessage: info.reason,
            kind: 'chat',
          });
          if (info.isRateLimit) {
            this.deps.limitTracker?.onRateLimited({
              keyId: candidate.key.id,
              providerId: candidate.provider.id,
              model: candidate.model.model,
              retryAfterMs: info.retryAfterMs,
              reason: info.reason,
            });
          }
          this.recordUsageSafe(
            candidate,
            inputTokens > 0 ? inputTokens : reachedProvider ? estimatedTokensIn : 0,
            outputTokens > 0 ? outputTokens : outEst,
            attempt,
            info.outcome,
            attemptStart,
            tokensEstimated,
            'chat',
          );

          if (attempt <= this.retries) {
            const delayMs =
              info.isRateLimit && info.retryAfterMs !== undefined
                ? info.retryAfterMs
                : backoffDelayMs(attempt, this.retryBaseMs, this.retryMaxMs);

            if (this.now() + delayMs > deadline) {
              candidateFailed = true;
              lastOutcome = 'max_total_wait';
              break;
            }

            yield {
              type: 'retry',
              attempt,
              max: this.retries,
              reason: info.reason,
            };
            if (emittedPartial) {
              yield { type: 'reset' };
            }

            try {
              await this.waitFn(delayMs, options.signal);
            } catch {
              yield { type: 'error', code: 'CANCELLED', message: 'Request cancelled' };
              return;
            }
            continue;
          }

          // Exhausted all 3 retries for this candidate.
          if (info.isAuthError) {
            // CR-006: temporary auth_paused cooldown — NEVER permanently disable key.
            this.pauseKey(candidate.key.id, 'auth');
          } else {
            this.pauseKey(candidate.key.id, 'circuit');
          }
          // Skip other keys in the same confirmed shared group after rate-limit exhaustion.
          if (info.isRateLimit && candidate.groupKey.startsWith('group:')) {
            for (let i = remaining.length - 1; i >= 0; i -= 1) {
              if (remaining[i]?.groupKey === candidate.groupKey) {
                remaining.splice(i, 1);
              }
            }
          }
          candidateFailed = true;
          break;
        }

        // Validate / repair tool calls cleanly before yielding them.
        const toolMap = new Map((options.tools ?? []).map((t) => [t.name, t]));
        for (const tc of rawToolCalls) {
          const toolDef = toolMap.get(tc.name);
          let check = parseAndValidateToolCall(tc.rawArguments, toolDef);
          if (!check.ok && toolDef) {
            // Ask the same model once to repair invalid arguments.
            const repaired = await this.attemptSingleToolRepair(
              candidate,
              apiKey,
              options,
              tc,
              check.error,
            );
            if (repaired) {
              check = parseAndValidateToolCall(repaired, toolDef);
            }
          }
          if (!check.ok) {
            this.recordUsageSafe(
              candidate,
              inputTokens,
              outputTokens,
              attempt,
              'tool_invalid',
              attemptStart,
            );
            yield { type: 'error', code: 'TOOL_INVALID_INPUT', message: check.error };
            return;
          }
          yield {
            type: 'toolCall',
            id: tc.id,
            name: tc.name,
            input: check.input,
          };
        }

        this.clearKeyPause(candidate.key.id);
        const tokensEstimated = inputTokens === 0 && outputTokens === 0;
        const finalIn = tokensEstimated ? estimatedTokensIn : inputTokens;
        const finalOut = tokensEstimated ? Math.ceil(streamedChars / 4) : outputTokens;
        this.deps.limitTracker?.onRequestFinished({
          reservationId,
          keyId: candidate.key.id,
          providerId: candidate.provider.id,
          model: candidate.model.model,
          tokensIn: finalIn,
          tokensOut: finalOut,
          estimated: tokensEstimated,
          estimatedTokensIn,
          kind: 'chat',
        });
        this.recordUsageSafe(
          candidate,
          finalIn,
          finalOut,
          attempt,
          'ok',
          attemptStart,
          tokensEstimated,
          'chat',
        );
        if (inputTokens > 0 || outputTokens > 0) {
          yield { type: 'usage', usage: { inputTokens, outputTokens } };
        }
        yield { type: 'done' };
        return;
      }

      if (candidateFailed) {
        sawProviderFailure = true;
        tried.push(`${label} (${lastOutcome})`);
      }
    }

    if (sawContextTooLarge && !sawProviderFailure) {
      yield {
        type: 'error',
        code: 'CONTEXT_TOO_LARGE',
        message: lastTooLargeMessage ?? 'Request exceeds every available model context window.',
      };
      return;
    }

    const earliest = this.getEarliestCooldownIso();
    yield {
      type: 'error',
      code: 'ALL_PROVIDERS_FAILED',
      message: `All providers failed. Tried: ${tried.join(', ')}${earliest ? `. Earliest retry at ${earliest}.` : ''}`,
    };
  }

  /**
   * Fast fill-in-the-middle completion for IDE autocomplete (M7).
   * Uses `completion`-purpose keys and `fim: true` models only; 2 s timeout, ZERO retries.
   */
  async complete(
    options: CompleteOptions,
  ): Promise<{ text: string; model: string; provider: string } | null> {
    const now = this.now();
    const keys = this.deps
      .listKeys()
      .filter((k) => k.enabled && k.purposes.includes('completion'))
      .sort((a, b) => a.sortOrder - b.sortOrder);

    for (const key of keys) {
      if (this.isPaused(key.id, now)) {
        continue;
      }
      const provider = this.deps.getProvider(key.providerId);
      if (!provider) {
        continue;
      }
      const model = this.catalog
        .list()
        .find(
          (m) =>
            m.provider === provider.id &&
            m.fim &&
            m.purposes.includes('completion') &&
            (!options.model || matchesModelSpec(m, options.model)),
        );
      if (!model) {
        continue;
      }

      try {
        validateProviderBaseUrl(provider.baseUrl, this.deps.allowLoopbackForTests);
        const apiKey = await this.deps.getSecret(key.id);
        const fimPath = provider.fimPath ?? '/fim/completions';
        const url = `${provider.baseUrl.replace(/\/+$/, '')}${fimPath}`;

        const startedAt = this.now();
        const estIn = Math.max(1, Math.ceil((options.prefix.length + options.suffix.length) / 4));
        const resId = newId();
        this.deps.limitTracker?.onRequestStarted({
          reservationId: resId,
          keyId: key.id,
          providerId: provider.id,
          model: model.model,
          estimatedTokensIn: estIn,
          kind: 'completion',
        });
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), this.completeTimeoutMs);
        const onAbort = () => controller.abort();
        options.signal?.addEventListener('abort', onAbort, { once: true });
        try {
          const res = await this.fetchImpl(url, {
            method: 'POST',
            redirect: 'error',
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${apiKey}`,
            },
            body: JSON.stringify({
              model: model.model,
              prompt: options.prefix,
              suffix: options.suffix,
              max_tokens: options.maxTokens ?? 128,
            }),
            signal: controller.signal,
          });
          const rawHeaders: Record<string, string> = {};
          res.headers.forEach((v, k) => {
            rawHeaders[k.toLowerCase()] = v;
          });
          this.deps.limitTracker?.onProviderHeaders(key.id, provider.id, model.model, rawHeaders);
          if (!res.ok) {
            this.deps.limitTracker?.onRequestFailed({
              reservationId: resId,
              keyId: key.id,
              providerId: provider.id,
              model: model.model,
              reachedProvider: true,
              estimatedTokensIn: estIn,
              errorMessage: `HTTP ${res.status}`,
              kind: 'completion',
            });
            return null;
          }
          const json = (await res.json()) as {
            choices?: Array<{ message?: { content?: string }; text?: string }>;
            usage?: { prompt_tokens?: number; completion_tokens?: number };
          };
          const text = json.choices?.[0]?.message?.content ?? json.choices?.[0]?.text ?? '';
          const tokIn = json.usage?.prompt_tokens ?? estIn;
          const tokOut = json.usage?.completion_tokens ?? Math.ceil(text.length / 4);
          const isEst = json.usage?.prompt_tokens === undefined;
          this.deps.limitTracker?.onRequestFinished({
            reservationId: resId,
            keyId: key.id,
            providerId: provider.id,
            model: model.model,
            tokensIn: tokIn,
            tokensOut: tokOut,
            estimated: isEst,
            estimatedTokensIn: estIn,
            kind: 'completion',
          });
          this.deps.recordUsage({
            keyId: key.id,
            providerId: provider.id,
            model: model.model,
            inputTokens: tokIn,
            outputTokens: tokOut,
            attempt: 1,
            outcome: 'ok',
            latencyMs: Math.max(0, this.now() - startedAt),
            tokensEstimated: isEst,
            requestKind: 'completion',
          });
          return text ? { text, model: model.model, provider: provider.id } : null;
        } catch (err) {
          this.deps.limitTracker?.onRequestFailed({
            reservationId: resId,
            keyId: key.id,
            providerId: provider.id,
            model: model.model,
            reachedProvider: false,
            estimatedTokensIn: estIn,
            errorMessage: err instanceof Error ? err.message : String(err),
            kind: 'completion',
          });
          return null;
        } finally {
          clearTimeout(timer);
          options.signal?.removeEventListener('abort', onAbort);
        }
      } catch {
        // Autocomplete drops silently on timeout/error (zero retries).
        return null;
      }
    }

    return null;
  }

  private async attemptSingleToolRepair(
    candidate: Candidate,
    apiKey: string,
    options: ChatOptions,
    tc: { id: string; name: string; rawArguments: string },
    error: string,
  ): Promise<string | null> {
    try {
      const baseReq = await options.build(candidate.model);
      const repairReq: CanonicalRequest = {
        ...baseReq,
        model: candidate.model.model,
        stream: true,
        messages: [
          ...baseReq.messages,
          {
            role: 'assistant',
            parts: [
              {
                type: 'toolCall',
                id: tc.id,
                name: tc.name,
                input: {},
                rawArguments: tc.rawArguments,
              },
            ],
          },
          {
            role: 'user',
            parts: [
              {
                type: 'text',
                text: `Your previous tool call "${tc.name}" had invalid arguments: ${error}. Return the corrected tool call once.`,
              },
            ],
          },
        ],
      };

      const dialect = getDialect(candidate.provider.dialect);
      const prepared = dialect.toProviderRequest(repairReq, candidate.provider, apiKey);
      const decoder = createDecoderForProvider(candidate.provider);

      for await (const sse of streamSse(
        prepared.url,
        { headers: prepared.headers, body: prepared.body },
        {
          firstByteTimeoutMs: this.firstByteTimeoutMs,
          stallTimeoutMs: this.stallTimeoutMs,
          signal: options.signal,
          fetchImpl: this.fetchImpl,
        },
      )) {
        for (const ev of decoder.push(sse)) {
          if (ev.type === 'toolCall' && ev.name === tc.name) {
            return ev.rawArguments;
          }
        }
      }
      for (const ev of decoder.flush()) {
        if (ev.type === 'toolCall' && ev.name === tc.name) {
          return ev.rawArguments;
        }
      }
      return null;
    } catch {
      return null;
    }
  }

  private buildCandidates(options: ChatOptions): Candidate[] {
    const now = this.now();
    const usageToday = this.getUsageTodayMap(now);
    const preferredSpec = options.model ?? this.priorityModels[options.task];
    const freeOnly = this.deps.getFreeModelsOnly?.() ?? false;
    const estTokens = options.needs?.contextTokens ?? 1;
    const allModels = this.catalog.list();
    const allKeys = this.deps.listKeys().filter((k) => k.enabled && k.purposes.includes('chat'));

    const raw: Candidate[] = [];
    for (const key of allKeys) {
      if (this.isPaused(key.id, now)) {
        continue;
      }
      const provider = this.deps.getProvider(key.providerId);
      if (!provider) {
        continue;
      }
      for (const model of allModels) {
        if (model.provider !== provider.id || !model.purposes.includes('chat')) {
          continue;
        }
        if (freeOnly) {
          const isFree = this.deps.limitTracker?.isModelFree
            ? this.deps.limitTracker.isModelFree(provider.id, model.model)
            : model.model.endsWith(':free') || provider.id.toLowerCase() === 'groq';
          if (!isFree) {
            continue;
          }
        }
        if (!meetsTaskQuality(model.quality, options.task)) {
          continue;
        }
        if (options.needs?.tools && !model.tools) {
          continue;
        }
        if (options.needs?.vision && !model.vision) {
          continue;
        }
        if (options.needs?.json && !model.json) {
          continue;
        }
        if (
          options.needs?.contextTokens !== undefined &&
          model.contextTokens < options.needs.contextTokens
        ) {
          continue;
        }

        const ranked = this.deps.limitTracker?.rankCandidate(key.id, model.model, estTokens);
        if (ranked?.skip) {
          continue;
        }

        const remaining = this.computeRemaining(key, model, usageToday.get(key.id));
        raw.push({
          key,
          provider,
          model,
          remainingRequests: ranked ? ranked.effectiveRequests : remaining.requests,
          remainingTokens: ranked ? ranked.effectiveTokens : remaining.tokens,
          limitSource: ranked
            ? ranked.isProviderReported
              ? 'reported'
              : ranked.effectiveRequests !== null || ranked.effectiveTokens !== null
                ? 'estimated'
                : 'unknown'
            : remaining.source,
          groupKey: ranked?.groupKey ?? `key:${key.id}`,
        });
      }
    }

    const preferredModelId = preferredSpec
      ? preferredSpec.includes('/')
        ? (raw.find((c) => matchesModelSpec(c.model, preferredSpec))?.model.model ??
          preferredSpec.split('/').slice(1).join('/'))
        : preferredSpec
      : undefined;

    // Order: exact preferred provider/model -> same model elsewhere -> highest remaining RPD -> TPD -> unknown -> sortOrder.
    raw.sort((a, b) => {
      if (preferredSpec) {
        const aExact = matchesModelSpec(a.model, preferredSpec) ? 0 : 1;
        const bExact = matchesModelSpec(b.model, preferredSpec) ? 0 : 1;
        if (aExact !== bExact) return aExact - bExact;
      }
      if (preferredModelId) {
        const aSame = a.model.model === preferredModelId ? 0 : 1;
        const bSame = b.model.model === preferredModelId ? 0 : 1;
        if (aSame !== bSame) return aSame - bSame;
      }

      const aReq = a.remainingRequests;
      const bReq = b.remainingRequests;
      if (aReq !== null && bReq !== null && aReq !== bReq) {
        return bReq - aReq;
      }
      if (aReq !== null && bReq === null) return -1;
      if (aReq === null && bReq !== null) return 1;

      const aTok = a.remainingTokens;
      const bTok = b.remainingTokens;
      if (aTok !== null && bTok !== null && aTok !== bTok) {
        return bTok - aTok;
      }
      if (aTok !== null && bTok === null) return -1;
      if (aTok === null && bTok !== null) return 1;

      return a.key.sortOrder - b.key.sortOrder;
    });

    return raw;
  }

  private getUsageTodayMap(nowMs: number): Map<string, { requests: number; tokens: number }> {
    const map = new Map<string, { requests: number; tokens: number }>();
    if (!this.deps.getUsageSince) {
      return map;
    }
    const dayStart = new Date(nowMs);
    dayStart.setUTCHours(0, 0, 0, 0);
    for (const row of this.deps.getUsageSince(dayStart.toISOString())) {
      map.set(row.keyId, { requests: row.requests, tokens: row.tokens });
    }
    return map;
  }

  private computeRemaining(
    key: KeyEntry,
    model: ModelCatalogEntry | undefined,
    used: { requests: number; tokens: number } | undefined,
  ): {
    requests: number | null;
    tokens: number | null;
    source: 'reported' | 'estimated' | 'unknown';
  } {
    const h = this.health.get(key.id);
    if (h && (h.reportedRequests !== null || h.reportedTokens !== null)) {
      return {
        requests: h.reportedRequests,
        tokens: h.reportedTokens,
        source: 'reported',
      };
    }
    if (model && (model.limits.rpd !== undefined || model.limits.tpd !== undefined)) {
      return {
        requests:
          model.limits.rpd !== undefined
            ? Math.max(0, model.limits.rpd - (used?.requests ?? 0))
            : null,
        tokens:
          model.limits.tpd !== undefined
            ? Math.max(0, model.limits.tpd - (used?.tokens ?? 0))
            : null,
        source: 'estimated',
      };
    }
    return { requests: null, tokens: null, source: 'unknown' };
  }

  private recordHeaders(keyId: string, limits: RateLimitHeaders): void {
    if (limits.remainingRequests === undefined && limits.remainingTokens === undefined) {
      return;
    }
    const h = this.getOrCreateHealth(keyId);
    if (limits.remainingRequests !== undefined) {
      h.reportedRequests = limits.remainingRequests;
    }
    if (limits.remainingTokens !== undefined) {
      h.reportedTokens = limits.remainingTokens;
    }
    h.reportedAt = this.now();
  }

  private pauseKey(keyId: string, kind: 'auth' | 'circuit'): void {
    const h = this.getOrCreateHealth(keyId);
    const now = this.now();
    if (kind === 'auth') {
      h.authPausedUntil = now + this.authPauseMs;
    } else {
      h.coolingUntil = now + this.circuitCooldownMs;
    }
  }

  private isPaused(keyId: string, nowMs: number): boolean {
    const h = this.health.get(keyId);
    if (!h) return false;
    return h.authPausedUntil > nowMs || h.coolingUntil > nowMs;
  }

  private getEarliestCooldownIso(): string | null {
    const now = this.now();
    let earliest: number | null = null;
    for (const h of this.health.values()) {
      for (const until of [h.authPausedUntil, h.coolingUntil]) {
        if (until > now && (earliest === null || until < earliest)) {
          earliest = until;
        }
      }
    }
    return earliest ? new Date(earliest).toISOString() : null;
  }

  private getOrCreateHealth(keyId: string): KeyHealth {
    let h = this.health.get(keyId);
    if (!h) {
      h = {
        authPausedUntil: 0,
        coolingUntil: 0,
        reportedRequests: null,
        reportedTokens: null,
        reportedAt: 0,
      };
      this.health.set(keyId, h);
    }
    return h;
  }

  private recordUsageSafe(
    candidate: Candidate,
    inputTokens: number,
    outputTokens: number,
    attempt: number,
    outcome: string,
    startedAt: number,
    tokensEstimated = false,
    requestKind: 'chat' | 'completion' | 'test' = 'chat',
  ): void {
    try {
      this.deps.recordUsage({
        keyId: candidate.key.id,
        providerId: candidate.provider.id,
        model: candidate.model.model,
        inputTokens,
        outputTokens,
        attempt,
        outcome,
        latencyMs: Math.max(0, this.now() - startedAt),
        tokensEstimated,
        requestKind,
      });
    } catch {
      // Usage logging failures must never break model streaming.
    }
  }
}
