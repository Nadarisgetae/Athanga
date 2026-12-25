export interface BackoffOptions {
  /** Number of retries after the first failure (e.g. 3 retries = 4 total attempts). */
  retries: number;
  /** Delay before the first retry in milliseconds. */
  baseMs: number;
  /** Maximum delay cap in milliseconds. */
  maxMs: number;
  /** Optional abort signal to cancel pending waits immediately. */
  signal?: AbortSignal | undefined;
  /** Optional wait function override for deterministic testing. */
  waitFn?: ((ms: number, signal?: AbortSignal) => Promise<void>) | undefined;
}

/** Computes exponential backoff delay capped at `maxMs` (attempt is 1-indexed retry number). */
export function backoffDelayMs(attempt: number, baseMs: number, maxMs: number): number {
  if (attempt < 1) {
    throw new RangeError('attempt must be >= 1');
  }
  return Math.min(maxMs, baseMs * 2 ** (attempt - 1));
}

function defaultWait(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(createAbortError());
  }
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(createAbortError());
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function createAbortError(): Error {
  const err = new Error('Operation cancelled');
  err.name = 'AbortError';
  return err;
}

/**
 * Runs `fn` and retries with exponential backoff up to `retries` times on failure (F-30).
 * Immediately stops when `signal` aborts.
 */
export async function withBackoff<T>(
  fn: (attempt: number) => Promise<T>,
  options: BackoffOptions,
): Promise<T> {
  const wait = options.waitFn ?? defaultWait;
  let lastError: unknown;

  for (let attempt = 0; attempt <= options.retries; attempt += 1) {
    if (options.signal?.aborted) {
      throw createAbortError();
    }
    try {
      return await fn(attempt);
    } catch (err) {
      lastError = err;
      if (attempt === options.retries || options.signal?.aborted) {
        throw err;
      }
      const delay = backoffDelayMs(attempt + 1, options.baseMs, options.maxMs);
      await wait(delay, options.signal);
    }
  }

  throw lastError;
}
