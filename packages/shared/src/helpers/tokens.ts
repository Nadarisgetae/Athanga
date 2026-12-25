export const DEFAULT_CHARS_PER_TOKEN = 4;

/**
 * Rough token estimate (ceil(chars / charsPerToken)) used before a provider call returns
 * real usage counts (F-28).
 */
export function estimateTokens(
  text: string,
  charsPerToken: number = DEFAULT_CHARS_PER_TOKEN,
): number {
  if (charsPerToken <= 0) {
    throw new RangeError('charsPerToken must be > 0');
  }
  if (text.length === 0) {
    return 0;
  }
  return Math.ceil(text.length / charsPerToken);
}

export interface TokenUsageRecord {
  estimatedInput: number;
  actualInput?: number | undefined;
  actualOutput?: number | undefined;
  source: 'estimated' | 'reported';
}

/** Tracks an estimated token count and replaces it once a provider reports real usage (F-28). */
export class TokenCounter {
  private readonly record: TokenUsageRecord;

  constructor(estimatedInput: number) {
    this.record = {
      estimatedInput: Math.max(0, Math.floor(estimatedInput)),
      source: 'estimated',
    };
  }

  /** Replaces the estimate with provider-reported input/output token counts. */
  setReported(inputTokens: number, outputTokens: number): void {
    this.record.actualInput = Math.max(0, Math.floor(inputTokens));
    this.record.actualOutput = Math.max(0, Math.floor(outputTokens));
    this.record.source = 'reported';
  }

  /** Returns the effective input token count (real if reported, else estimate). */
  get inputTokens(): number {
    return this.record.actualInput ?? this.record.estimatedInput;
  }

  /** Returns the reported output token count, or 0 if not yet reported. */
  get outputTokens(): number {
    return this.record.actualOutput ?? 0;
  }

  /** Returns whether the current counts came from a provider report or an estimate. */
  get source(): 'estimated' | 'reported' {
    return this.record.source;
  }

  /** Returns a shallow snapshot of the current record. */
  snapshot(): Readonly<TokenUsageRecord> {
    return { ...this.record };
  }
}
