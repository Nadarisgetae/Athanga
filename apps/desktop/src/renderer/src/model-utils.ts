import { TASK_QUALITY_FLOOR, type QualityLevel, type TaskClass } from '@athanga/shared';

const QUALITY_RANK: Readonly<Record<QualityLevel, number>> = {
  basic: 1,
  good: 2,
  best: 3,
};

/** Returns true when `quality` is strictly below the recommended floor for `task`. */
export function isModelBelowQualityFloor(quality: QualityLevel, task: TaskClass): boolean {
  return QUALITY_RANK[quality] < QUALITY_RANK[TASK_QUALITY_FLOOR[task]];
}

export interface RemainingLimitLike {
  remainingRequests: number | null;
  remainingTokens: number | null;
  limitSource: 'reported' | 'estimated' | 'unknown';
}

/** Formats remaining key quota plainly, always labeling whether reported or estimated. */
export function formatRemaining(entry: RemainingLimitLike): string {
  if (entry.limitSource === 'unknown') {
    return 'unknown';
  }
  const parts: string[] = [];
  if (entry.remainingRequests !== null) {
    parts.push(`${entry.remainingRequests} req`);
  }
  if (entry.remainingTokens !== null) {
    parts.push(`${entry.remainingTokens} tok`);
  }
  if (parts.length === 0) {
    return 'unknown';
  }
  return `${parts.join(', ')} (${entry.limitSource})`;
}
