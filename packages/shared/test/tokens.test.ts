import { describe, expect, it } from 'vitest';
import { TokenCounter, estimateTokens } from '../src/helpers/tokens.js';

describe('tokens', () => {
  it('estimates tokens based on character count and ratio', () => {
    expect(estimateTokens('')).toBe(0);
    expect(estimateTokens('abcd')).toBe(1);
    expect(estimateTokens('abcde')).toBe(2);
    expect(estimateTokens('abcdef', 3)).toBe(2);
    expect(() => estimateTokens('hi', 0)).toThrow(RangeError);
  });

  it('replaces estimates once provider usage is reported', () => {
    const counter = new TokenCounter(120);
    expect(counter.source).toBe('estimated');
    expect(counter.inputTokens).toBe(120);
    expect(counter.outputTokens).toBe(0);

    counter.setReported(98, 42);
    expect(counter.source).toBe('reported');
    expect(counter.inputTokens).toBe(98);
    expect(counter.outputTokens).toBe(42);
    expect(counter.snapshot()).toEqual({
      estimatedInput: 120,
      actualInput: 98,
      actualOutput: 42,
      source: 'reported',
    });
  });
});
