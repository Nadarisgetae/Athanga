import { createHash } from 'node:crypto';
import { DEFAULT_LOOP_THRESHOLD, DEFAULT_LOOP_WINDOW } from './types.js';

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(canonicalize);
  }
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      out[key] = canonicalize((value as Record<string, unknown>)[key]);
    }
    return out;
  }
  return value;
}

export function fingerprintToolCallResult(
  toolName: string,
  input: unknown,
  resultContent: string,
): string {
  const payload = JSON.stringify({
    tool: toolName.toLowerCase(),
    input: canonicalize(input),
    resultHash: createHash('sha256').update(resultContent, 'utf8').digest('hex'),
  });
  return createHash('sha256').update(payload, 'utf8').digest('hex');
}

export type LoopAction = 'none' | 'warn' | 'pause';

/**
 * Detects stuck tool loops (Condition #11).
 * Tracks the last `windowSize` (default 6) completed `(toolName, canonicalInput, resultHash)` tuples.
 * Catches both `A, A, A` and alternating `A, B, A, B, A, B`.
 * First time a tuple reaches `threshold` (default 3) → `warn`; second time → `pause`.
 */
export class LoopDetector {
  private readonly recent: string[] = [];
  private warned: boolean;

  constructor(
    private readonly threshold = DEFAULT_LOOP_THRESHOLD,
    private readonly windowSize = DEFAULT_LOOP_WINDOW,
    alreadyWarned = false,
  ) {
    this.warned = alreadyWarned;
  }

  record(toolName: string, input: unknown, resultContent: string): LoopAction {
    const sig = fingerprintToolCallResult(toolName, input, resultContent);
    this.recent.push(sig);
    if (this.recent.length > this.windowSize) {
      this.recent.shift();
    }
    const count = this.recent.filter((s) => s === sig).length;
    if (count >= this.threshold) {
      if (!this.warned) {
        this.warned = true;
        return 'warn';
      }
      return 'pause';
    }
    return 'none';
  }

  hasWarned(): boolean {
    return this.warned;
  }
}
