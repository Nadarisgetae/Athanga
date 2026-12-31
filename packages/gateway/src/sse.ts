import type { RateLimitHeaders, RawSseEvent } from './types.js';

export class ProviderHttpError extends Error {
  readonly status: number;
  readonly body: string;
  readonly rateLimits: RateLimitHeaders;
  readonly rawHeaders: Record<string, string>;

  constructor(
    status: number,
    body: string,
    rateLimits: RateLimitHeaders,
    rawHeaders: Record<string, string> = {},
  ) {
    super(`Provider HTTP ${status}: ${body.slice(0, 300)}`);
    this.name = 'ProviderHttpError';
    this.status = status;
    this.body = body;
    this.rateLimits = rateLimits;
    this.rawHeaders = rawHeaders;
  }
}

export class ProviderTimeoutError extends Error {
  readonly phase: 'first_byte' | 'stall';

  constructor(phase: 'first_byte' | 'stall', timeoutMs: number) {
    super(`Provider timed out (${phase}) after ${timeoutMs}ms`);
    this.name = 'ProviderTimeoutError';
    this.phase = phase;
  }
}

export class StreamInterruptedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'StreamInterruptedError';
  }
}

function parseDurationMs(raw: string | null): number | undefined {
  if (!raw) {
    return undefined;
  }
  const trimmed = raw.trim();
  const numeric = Number(trimmed);
  if (Number.isFinite(numeric) && numeric >= 0) {
    return Math.round(numeric * 1000);
  }
  // Support compact formats like "1m2s", "500ms", "12s".
  let total = 0;
  let matched = false;
  for (const m of trimmed.matchAll(/(\d+(?:\.\d+)?)(ms|s|m|h)/g)) {
    matched = true;
    const value = Number(m[1]);
    const unit = m[2];
    if (unit === 'ms') total += value;
    else if (unit === 's') total += value * 1000;
    else if (unit === 'm') total += value * 60_000;
    else if (unit === 'h') total += value * 3_600_000;
  }
  if (matched) {
    return Math.round(total);
  }
  const dateMs = Date.parse(trimmed);
  if (Number.isFinite(dateMs)) {
    return Math.max(0, dateMs - Date.now());
  }
  return undefined;
}

function parseOptionalInt(raw: string | null): number | undefined {
  if (!raw) {
    return undefined;
  }
  const n = Number.parseInt(raw.trim(), 10);
  return Number.isFinite(n) && n >= 0 ? n : undefined;
}

/** Extracts retry-after and rate-limit quota headers across OpenAI/Groq/Anthropic conventions. */
export function extractRateLimitHeaders(headers: Headers): RateLimitHeaders {
  return {
    retryAfterMs: parseDurationMs(headers.get('retry-after')),
    remainingRequests:
      parseOptionalInt(headers.get('x-ratelimit-remaining-requests')) ??
      parseOptionalInt(headers.get('anthropic-ratelimit-requests-remaining')),
    remainingTokens:
      parseOptionalInt(headers.get('x-ratelimit-remaining-tokens')) ??
      parseOptionalInt(headers.get('anthropic-ratelimit-tokens-remaining')),
    resetRequestsMs:
      parseDurationMs(headers.get('x-ratelimit-reset-requests')) ??
      parseDurationMs(headers.get('anthropic-ratelimit-requests-reset')),
    resetTokensMs:
      parseDurationMs(headers.get('x-ratelimit-reset-tokens')) ??
      parseDurationMs(headers.get('anthropic-ratelimit-tokens-reset')),
  };
}

export interface StreamSseOptions {
  firstByteTimeoutMs?: number | undefined;
  stallTimeoutMs?: number | undefined;
  signal?: AbortSignal | undefined;
  fetchImpl?: typeof fetch | undefined;
  onHeaders?: ((rateLimits: RateLimitHeaders) => void) | undefined;
  onRawHeaders?: ((rawHeaders: Record<string, string>) => void) | undefined;
}

/**
 * Shared chunk-safe SSE transport using plain `fetch`.
 * Enforces `redirect: 'error'` so API keys are never forwarded across redirects.
 */
export async function* streamSse(
  url: string,
  init: { method?: string; headers: Record<string, string>; body: string },
  options: StreamSseOptions = {},
): AsyncIterable<RawSseEvent> {
  const firstByteTimeoutMs = options.firstByteTimeoutMs ?? 20_000;
  const stallTimeoutMs = options.stallTimeoutMs ?? 15_000;
  const fetchFn = options.fetchImpl ?? fetch;

  const controller = new AbortController();
  let timedOutPhase: 'first_byte' | 'stall' | null = null;
  let timer: NodeJS.Timeout | undefined;

  const clearTimer = () => {
    if (timer) {
      clearTimeout(timer);
      timer = undefined;
    }
  };

  const armTimer = (phase: 'first_byte' | 'stall', ms: number) => {
    clearTimer();
    timer = setTimeout(() => {
      timedOutPhase = phase;
      controller.abort();
    }, ms);
  };

  const onCallerAbort = () => controller.abort();
  if (options.signal) {
    if (options.signal.aborted) {
      controller.abort();
    } else {
      options.signal.addEventListener('abort', onCallerAbort, { once: true });
    }
  }

  try {
    armTimer('first_byte', firstByteTimeoutMs);
    let response: Response;
    try {
      response = await fetchFn(url, {
        method: init.method ?? 'POST',
        headers: init.headers,
        body: init.body,
        redirect: 'error',
        signal: controller.signal,
      });
    } catch (err) {
      if (timedOutPhase) {
        throw new ProviderTimeoutError(timedOutPhase, firstByteTimeoutMs);
      }
      throw err;
    }

    const rateLimits = extractRateLimitHeaders(response.headers);
    const rawHeaders: Record<string, string> = {};
    response.headers.forEach((value, key) => {
      rawHeaders[key.toLowerCase()] = value;
    });
    options.onHeaders?.(rateLimits);
    options.onRawHeaders?.(rawHeaders);

    if (!response.ok) {
      clearTimer();
      const body = await response.text().catch(() => '');
      throw new ProviderHttpError(response.status, body, rateLimits, rawHeaders);
    }

    if (!response.body) {
      clearTimer();
      throw new StreamInterruptedError('Provider response had no body stream');
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder('utf-8');
    let buffer = '';
    let eventName: string | undefined;
    let dataLines: string[] = [];

    const flushEvent = (): RawSseEvent | null => {
      if (dataLines.length === 0) {
        eventName = undefined;
        return null;
      }
      const ev: RawSseEvent = {
        ...(eventName ? { event: eventName } : {}),
        data: dataLines.join('\n'),
      };
      eventName = undefined;
      dataLines = [];
      return ev;
    };

    try {
      while (true) {
        armTimer('stall', stallTimeoutMs);
        let chunk: ReadableStreamReadResult<Uint8Array>;
        try {
          chunk = await reader.read();
        } catch (err) {
          if (timedOutPhase === 'stall') {
            throw new ProviderTimeoutError('stall', stallTimeoutMs);
          }
          if (options.signal?.aborted) {
            throw err;
          }
          throw new StreamInterruptedError(
            err instanceof Error ? err.message : 'Stream disconnected mid-reply',
          );
        }

        if (chunk.done) {
          clearTimer();
          break;
        }

        buffer += decoder.decode(chunk.value, { stream: true });
        buffer = buffer.replace(/\r\n/g, '\n').replace(/\r/g, '\n');

        let newlineIdx = buffer.indexOf('\n');
        while (newlineIdx !== -1) {
          const line = buffer.slice(0, newlineIdx);
          buffer = buffer.slice(newlineIdx + 1);

          if (line === '') {
            const ev = flushEvent();
            if (ev) {
              yield ev;
            }
          } else if (line.startsWith(':')) {
            // SSE comment / keep-alive ping.
          } else if (line.startsWith('event:')) {
            eventName = line.slice(6).trim();
          } else if (line.startsWith('data:')) {
            dataLines.push(line.slice(5).trimStart());
          }

          newlineIdx = buffer.indexOf('\n');
        }
      }

      buffer += decoder.decode();
      if (buffer.startsWith('data:')) {
        dataLines.push(buffer.slice(5).trimStart());
      }
      const trailing = flushEvent();
      if (trailing) {
        yield trailing;
      }
    } finally {
      clearTimer();
      await reader.cancel().catch(() => {});
    }
  } finally {
    clearTimer();
    options.signal?.removeEventListener('abort', onCallerAbort);
  }
}
