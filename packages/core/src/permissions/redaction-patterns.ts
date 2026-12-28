import { DEFAULT_SECRET_PATTERNS } from '@athanga/shared';

/**
 * M12-owned secret redaction pattern registry (F-05).
 * Extends `@athanga/shared` base patterns with additional cloud, CI, and token formats.
 */
export const M12_EXTRA_SECRET_PATTERNS: readonly RegExp[] = [
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g,
  /\b(?:sk|rk)_live_[A-Za-z0-9]{16,}\b/g,
  /\bnpm_[A-Za-z0-9]{20,}\b/g,
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
  /(?:api[_-]?key|password|secret|token)\s*[:=]\s*["']?[A-Za-z0-9._~+/-]{12,}["']?/gi,
];

export function buildM12SecretPatterns(): readonly RegExp[] {
  return [...DEFAULT_SECRET_PATTERNS, ...M12_EXTRA_SECRET_PATTERNS];
}
