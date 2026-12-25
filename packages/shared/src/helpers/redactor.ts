const REDACTED = '[REDACTED]';

/**
 * Default secret patterns covering common API key prefixes and bearer headers.
 * M12 owns extending this list when tool safety rules are built (F-05).
 */
export const DEFAULT_SECRET_PATTERNS: readonly RegExp[] = [
  /\bBearer\s+[A-Za-z0-9._~+/-]+=*/gi,
  /\bsk-[A-Za-z0-9_-]{16,}\b/g,
  /\bsk-ant-[A-Za-z0-9_-]{16,}\b/g,
  /\bAIza[0-9A-Za-z_-]{20,}\b/g,
  /\bgsk_[A-Za-z0-9]{16,}\b/g,
  /\bgh[pousr]_[A-Za-z0-9]{20,}\b/g,
];

/**
 * Shared secret redactor (F-05).
 * Removes both registered literal secret values (populated by M4) and known key patterns
 * from strings, errors, and nested objects.
 */
export class Redactor {
  private readonly secrets = new Set<string>();
  private readonly patterns: RegExp[];

  constructor(patterns: readonly RegExp[] = DEFAULT_SECRET_PATTERNS) {
    // Strip stateful global flags while cloning so callers' regexes are never mutated.
    this.patterns = patterns.map((p) => {
      const flags = p.flags.includes('g') ? p.flags : `${p.flags}g`;
      return new RegExp(p.source, flags);
    });
  }

  /** Registers an exact secret value to scrub from all outputs. Short values (< 4 chars) are ignored. */
  registerSecret(secret: string): void {
    if (secret.length >= 4) {
      this.secrets.add(secret);
    }
  }

  /** Removes a previously registered secret value. */
  unregisterSecret(secret: string): void {
    this.secrets.delete(secret);
  }

  /** Clears all registered literal secret values. */
  clearSecrets(): void {
    this.secrets.clear();
  }

  /** Scrubs secrets from a string. */
  redactString(input: string): string {
    let out = input;
    // Replace longest secrets first so a shorter prefix cannot leave a tail exposed.
    const sorted = Array.from(this.secrets).sort((a, b) => b.length - a.length);
    for (const secret of sorted) {
      out = out.split(secret).join(REDACTED);
    }
    for (const pattern of this.patterns) {
      pattern.lastIndex = 0;
      out = out.replace(pattern, (match) =>
        match.toLowerCase().startsWith('bearer ') ? `Bearer ${REDACTED}` : REDACTED,
      );
    }
    return out;
  }

  /** Recursively scrubs secrets from strings, arrays, plain objects, and Error instances. */
  redact<T>(value: T, seen = new WeakSet<object>()): T {
    if (typeof value === 'string') {
      return this.redactString(value) as T;
    }
    if (value === null || typeof value !== 'object') {
      return value;
    }
    if (seen.has(value)) {
      return '[Circular]' as T;
    }
    seen.add(value);

    if (Array.isArray(value)) {
      return value.map((item) => this.redact(item, seen)) as T;
    }
    if (value instanceof Error) {
      const copy: Record<string, unknown> = {
        name: value.name,
        message: this.redactString(value.message),
      };
      if (value.stack !== undefined) {
        copy['stack'] = this.redactString(value.stack);
      }
      return copy as T;
    }

    const result: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      result[k] = this.redact(v, seen);
    }
    return result as T;
  }
}
