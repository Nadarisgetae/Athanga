import { describe, expect, it, vi } from 'vitest';
import { backoffDelayMs, withBackoff } from '../src/helpers/backoff.js';

describe('backoff', () => {
  it('computes exponential delays capped at maxMs', () => {
    expect(backoffDelayMs(1, 1000, 4000)).toBe(1000);
    expect(backoffDelayMs(2, 1000, 4000)).toBe(2000);
    expect(backoffDelayMs(3, 1000, 4000)).toBe(4000);
    expect(backoffDelayMs(4, 1000, 4000)).toBe(4000);
    expect(() => backoffDelayMs(0, 1000, 4000)).toThrow(RangeError);
  });

  it('retries exactly the requested number of times with 1-2-4s progression', async () => {
    const delays: number[] = [];
    const fn = vi.fn(async (attempt: number) => {
      if (attempt < 3) {
        throw new Error(`fail ${attempt}`);
      }
      return 'ok';
    });

    const result = await withBackoff(fn, {
      retries: 3,
      baseMs: 1000,
      maxMs: 4000,
      waitFn: async (ms) => {
        delays.push(ms);
      },
    });

    expect(result).toBe('ok');
    expect(fn).toHaveBeenCalledTimes(4);
    expect(delays).toEqual([1000, 2000, 4000]);
  });

  it('rethrows the last error after exhausting retries', async () => {
    const fn = vi.fn(async () => {
      throw new Error('always fails');
    });

    await expect(
      withBackoff(fn, {
        retries: 2,
        baseMs: 10,
        maxMs: 100,
        waitFn: async () => {},
      }),
    ).rejects.toThrow('always fails');

    expect(fn).toHaveBeenCalledTimes(3);
  });

  it('cancels a pending wait immediately when aborted', async () => {
    const controller = new AbortController();
    const fn = vi.fn(async () => {
      throw new Error('transient');
    });

    const promise = withBackoff(fn, {
      retries: 3,
      baseMs: 60_000,
      maxMs: 60_000,
      signal: controller.signal,
    });

    await Promise.resolve();
    controller.abort();

    await expect(promise).rejects.toMatchObject({ name: 'AbortError' });
    expect(fn).toHaveBeenCalledTimes(1);
  });
});
