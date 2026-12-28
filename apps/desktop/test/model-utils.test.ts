import { describe, expect, it } from 'vitest';
import { formatRemaining, isModelBelowQualityFloor } from '../src/renderer/src/model-utils.js';

describe('model-utils', () => {
  it('flags models below the recommended task quality floor without hiding them', () => {
    expect(isModelBelowQualityFloor('basic', 'fast')).toBe(false);
    expect(isModelBelowQualityFloor('basic', 'summarize')).toBe(false);
    expect(isModelBelowQualityFloor('basic', 'code')).toBe(true);
    expect(isModelBelowQualityFloor('good', 'code')).toBe(false);
    expect(isModelBelowQualityFloor('basic', 'plan')).toBe(true);
    expect(isModelBelowQualityFloor('good', 'plan')).toBe(true);
    expect(isModelBelowQualityFloor('best', 'plan')).toBe(false);
  });

  it('formats remaining limits with source label', () => {
    expect(
      formatRemaining({ remainingRequests: 42, remainingTokens: 1200, limitSource: 'reported' }),
    ).toBe('42 req, 1200 tok (reported)');
    expect(
      formatRemaining({ remainingRequests: 90, remainingTokens: null, limitSource: 'estimated' }),
    ).toBe('90 req (estimated)');
    expect(
      formatRemaining({ remainingRequests: null, remainingTokens: null, limitSource: 'unknown' }),
    ).toBe('unknown');
  });
});
