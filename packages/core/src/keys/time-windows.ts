import type { LimitResetRule, LimitWindow } from './types.js';

/**
 * Parses provider reset durations into milliseconds:
 * - Plain numbers (seconds, e.g. `"60"`, `"7.5"`)
 * - Compound Go-style durations (`"7.66s"`, `"2m59.56s"`, `"1h12m"`, `"500ms"`)
 * - ISO / HTTP date strings (`"2026-12-31T12:00:00Z"`, RFC 7231 dates)
 */
export function parseResetValueToMs(
  raw: string | null | undefined,
  nowMs = Date.now(),
): number | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;

  // 1. Plain numeric seconds (e.g. Retry-After: 30)
  if (/^\d+(\.\d+)?$/.test(trimmed)) {
    const secs = Number(trimmed);
    return Number.isFinite(secs) && secs >= 0 ? Math.round(secs * 1_000) : null;
  }

  // 2. Compound duration tokens (e.g. "2m59.56s", "6m0s", "7.66s", "1h30m", "250ms")
  if (/^(\d+(\.\d+)?(ms|h|m|s))+$/i.test(trimmed)) {
    let totalMs = 0;
    for (const m of trimmed.matchAll(/(\d+(?:\.\d+)?)(ms|h|m|s)/gi)) {
      const val = Number(m[1]);
      const unit = (m[2] ?? '').toLowerCase();
      if (unit === 'ms') totalMs += val;
      else if (unit === 's') totalMs += val * 1_000;
      else if (unit === 'm') totalMs += val * 60_000;
      else if (unit === 'h') totalMs += val * 3_600_000;
    }
    return Math.round(totalMs);
  }

  // 3. Full timestamp (ISO 8601 or HTTP-date)
  const parsed = Date.parse(trimmed);
  if (Number.isFinite(parsed)) {
    return Math.max(0, parsed - nowMs);
  }

  return null;
}

export function parseResetToIso(raw: string | null | undefined, nowMs = Date.now()): string | null {
  const deltaMs = parseResetValueToMs(raw, nowMs);
  if (deltaMs === null) return null;
  return new Date(nowMs + deltaMs).toISOString();
}

/** Infers a window from reset duration when a generic header omits window semantics. */
export function inferWindowFromResetMs(resetMs: number | null): LimitWindow {
  if (resetMs === null) return 'minute';
  if (resetMs <= 120_000) return 'minute';
  if (resetMs <= 5_400_000) return 'hour';
  if (resetMs <= 172_800_000) return 'day';
  return 'month';
}

/**
 * Extracts local calendar date parts (year, month, day, hour, minute, second) in an IANA time zone
 * using Node's built-in `Intl.DateTimeFormat` — zero external deps, full DST accuracy.
 */
function getZonedParts(
  date: Date,
  timeZone: string,
): {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
} {
  const dtf = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  });
  const map: Record<string, number> = {};
  for (const part of dtf.formatToParts(date)) {
    if (part.type !== 'literal') {
      map[part.type] = Number(part.value);
    }
  }
  return {
    year: map['year'] ?? date.getUTCFullYear(),
    month: map['month'] ?? date.getUTCMonth() + 1,
    day: map['day'] ?? date.getUTCDate(),
    hour: (map['hour'] ?? 0) === 24 ? 0 : (map['hour'] ?? 0),
    minute: map['minute'] ?? 0,
    second: map['second'] ?? 0,
  };
}

/**
 * Finds the exact UTC epoch ms corresponding to local midnight (`00:00:00`) for the given
 * `(year, month, day)` in `timeZone` (DST-safe for `America/Los_Angeles` spring-forward/fall-back).
 */
export function zonedMidnightToUtcMs(
  year: number,
  month: number,
  day: number,
  timeZone: string,
): number {
  const approxUtc = Date.UTC(year, month - 1, day, 0, 0, 0);
  // Compute offset at approxUtc, refine once to handle DST boundary accurately.
  const offsetAt = (ms: number): number => {
    const p = getZonedParts(new Date(ms), timeZone);
    const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
    return asUtc - ms;
  };
  const firstGuess = approxUtc - offsetAt(approxUtc);
  return approxUtc - offsetAt(firstGuess);
}

/** Computes the start of the current fixed daily window (most recent midnight in `timeZone`). */
export function getCurrentDayStartUtcMs(timeZone: string, nowMs = Date.now()): number {
  const p = getZonedParts(new Date(nowMs), timeZone);
  return zonedMidnightToUtcMs(p.year, p.month, p.day, timeZone);
}

/** Computes the exact next fixed daily reset instant (next midnight in `timeZone`). */
export function getNextDayResetUtcMs(timeZone: string, nowMs = Date.now()): number {
  const p = getZonedParts(new Date(nowMs), timeZone);
  const nextDate = new Date(Date.UTC(p.year, p.month - 1, p.day + 1));
  return zonedMidnightToUtcMs(
    nextDate.getUTCFullYear(),
    nextDate.getUTCMonth() + 1,
    nextDate.getUTCDate(),
    timeZone,
  );
}

export function getWindowDurationMs(window: LimitWindow): number {
  switch (window) {
    case 'minute':
      return 60_000;
    case 'hour':
      return 3_600_000;
    case 'day':
      return 86_400_000;
    case 'month':
      return 30 * 86_400_000;
  }
}

export function computeWindowStartMs(
  window: LimitWindow,
  resetRule: LimitResetRule,
  nowMs = Date.now(),
): number {
  if (window === 'day' && resetRule === 'utc_midnight') {
    return getCurrentDayStartUtcMs('UTC', nowMs);
  }
  if (window === 'day' && resetRule === 'pacific_midnight') {
    return getCurrentDayStartUtcMs('America/Los_Angeles', nowMs);
  }
  return nowMs - getWindowDurationMs(window);
}

export function computeNextResetIso(
  window: LimitWindow,
  resetRule: LimitResetRule,
  nowMs = Date.now(),
): string {
  if (window === 'day' && resetRule === 'utc_midnight') {
    return new Date(getNextDayResetUtcMs('UTC', nowMs)).toISOString();
  }
  if (window === 'day' && resetRule === 'pacific_midnight') {
    return new Date(getNextDayResetUtcMs('America/Los_Angeles', nowMs)).toISOString();
  }
  return new Date(nowMs + getWindowDurationMs(window)).toISOString();
}
