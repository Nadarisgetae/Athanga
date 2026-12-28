export interface ParsedCommand {
  readonly ambiguous: boolean;
  readonly parts: readonly string[];
  readonly reason?: string | undefined;
}

/**
 * Conservative shell command splitter for Windows/POSIX command chains (M12, WP-09).
 * Splits on `&&`, `||`, `;`, `|`, and newlines while tracking quotes and escapes.
 * Fails closed (`ambiguous: true`) on unclosed quotes, substitutions (`$(...)`, backticks),
 * subshells (`(...)`), redirections (`>`, `<`), or anything hard to verify statically.
 */
export function splitShellCommand(rawCommand: string): ParsedCommand {
  const command = rawCommand.trim();
  if (command.length === 0) {
    return { ambiguous: true, parts: [], reason: 'Empty command' };
  }

  const parts: string[] = [];
  let current = '';
  let quote: "'" | '"' | null = null;

  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i]!;
    const next = command[i + 1];

    if (ch === '`' && quote !== "'") {
      return { ambiguous: true, parts: [command], reason: 'Backtick command substitution' };
    }
    if (ch === '$' && next === '(' && quote !== "'") {
      return { ambiguous: true, parts: [command], reason: 'Command substitution $(...)' };
    }

    if (ch === '\\' && quote !== "'" && i + 1 < command.length) {
      current += ch + (command[i + 1] ?? '');
      i += 1;
      continue;
    }

    if (quote) {
      current += ch;
      if (ch === quote) {
        quote = null;
      }
      continue;
    }

    if (ch === "'" || ch === '"') {
      quote = ch;
      current += ch;
      continue;
    }

    if (ch === '(' || ch === ')') {
      return { ambiguous: true, parts: [command], reason: 'Subshell or grouping operator' };
    }

    if (ch === '>' || ch === '<') {
      return { ambiguous: true, parts: [command], reason: 'Shell redirection operator' };
    }

    if (ch === '&' && next === '&') {
      if (current.trim()) parts.push(current.trim());
      current = '';
      i += 1;
      continue;
    }
    if (ch === '|' && next === '|') {
      if (current.trim()) parts.push(current.trim());
      current = '';
      i += 1;
      continue;
    }
    if (ch === '&' || ch === '|' || ch === ';' || ch === '\n' || ch === '\r') {
      if (current.trim()) parts.push(current.trim());
      current = '';
      continue;
    }

    current += ch;
  }

  if (quote !== null) {
    return { ambiguous: true, parts: [command], reason: 'Unclosed quote' };
  }

  if (current.trim()) {
    parts.push(current.trim());
  }

  if (parts.length === 0) {
    return { ambiguous: true, parts: [command], reason: 'No executable command part parsed' };
  }

  return { ambiguous: false, parts };
}

/**
 * Matches a rule pattern against a single command part, path, or URL.
 * - `*` matches everything.
 * - For `execute`: exact match or word-boundary prefix match (`npm test` matches `npm test --watch`,
 *   never `npm tester`).
 * - For paths/URLs: normalized case-insensitive exact match or prefix ending at `/` or `*`.
 */
export function matchesRulePattern(pattern: string, target: string, isCommand: boolean): boolean {
  const cleanPattern = pattern.trim();
  const cleanTarget = target.trim();
  if (cleanPattern === '*') {
    return true;
  }
  if (isCommand) {
    const p = cleanPattern.replace(/\s+/g, ' ');
    const t = cleanTarget.replace(/\s+/g, ' ');
    return t === p || t.startsWith(`${p} `);
  }
  const normP = cleanPattern.replace(/\\/g, '/').toLowerCase();
  const normT = cleanTarget.replace(/\\/g, '/').toLowerCase();
  if (normP.endsWith('*')) {
    return normT.startsWith(normP.slice(0, -1));
  }
  return normT === normP || normT.startsWith(`${normP.replace(/\/$/, '')}/`);
}
