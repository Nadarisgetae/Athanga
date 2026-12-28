import { existsSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { basename, isAbsolute, join, relative, resolve } from 'node:path';
import { estimateTokens } from '@athanga/shared';
import type { LeftOutEntry, ProjectContextInfo } from './types.js';

export const DEFAULT_INSTRUCTIONS_TOKEN_CAP = 2000;
export const DEFAULT_MEMORY_TOKEN_CAP = 1000;
const INSTRUCTIONS_BUDGET_SHARE = 0.25;
const MEMORY_BUDGET_SHARE = 0.15;
const TRUNCATION_MARKER = '\n[...truncated]';

/**
 * Expanded deny-list for files that must never be auto-included in context (Rule 3 / WP-07).
 * Checks normalized relative path suffixes and basename patterns case-insensitively.
 */
export function isSecretFileName(relativePath: string): boolean {
  const normalized = relativePath.replace(/\\/g, '/').toLowerCase();
  const base = basename(normalized);

  if (
    base === '.env' ||
    base.startsWith('.env.') ||
    base.endsWith('.pem') ||
    base.endsWith('.key') ||
    base.endsWith('.pfx') ||
    base.endsWith('.p12') ||
    base === '.npmrc' ||
    base === '.netrc' ||
    base === '.git-credentials' ||
    base.startsWith('secrets.') ||
    base === 'id_rsa' ||
    base.startsWith('id_rsa.') ||
    base === 'id_ed25519' ||
    base.startsWith('id_ed25519.') ||
    base === 'id_ecdsa' ||
    base.startsWith('id_ecdsa.')
  ) {
    return true;
  }

  if (normalized === '.aws/credentials' || normalized.endsWith('/.aws/credentials')) {
    return true;
  }

  return false;
}

function isInsideRoot(rootReal: string, candidateReal: string): boolean {
  const rel = relative(rootReal, candidateReal);
  return rel.length === 0 || (!rel.startsWith('..') && !isAbsolute(rel));
}

function safeReadProjectFile(
  rootReal: string,
  relPath: string,
  leftOut: LeftOutEntry[],
): string | null {
  if (isSecretFileName(relPath)) {
    leftOut.push({ kind: 'secret_file_skipped', detail: relPath });
    return null;
  }

  const fullPath = resolve(rootReal, relPath);
  if (!existsSync(fullPath)) {
    return null;
  }

  let fileReal: string;
  try {
    fileReal = realpathSync(fullPath);
  } catch {
    return null;
  }

  if (!isInsideRoot(rootReal, fileReal)) {
    leftOut.push({ kind: 'symlink_escaped', detail: relPath });
    return null;
  }

  const realRel = relative(rootReal, fileReal);
  if (isSecretFileName(realRel)) {
    leftOut.push({ kind: 'secret_file_skipped', detail: relPath });
    return null;
  }

  try {
    return readFileSync(fileReal, 'utf8');
  } catch {
    return null;
  }
}

export function truncateToTokenCap(
  text: string,
  maxTokens: number,
  charsPerToken: number,
): { text: string; truncated: boolean } {
  if (maxTokens <= 0) {
    return { text: '', truncated: text.length > 0 };
  }
  if (estimateTokens(text, charsPerToken) <= maxTokens) {
    return { text, truncated: false };
  }
  const markerTokens = estimateTokens(TRUNCATION_MARKER, charsPerToken);
  const allowedChars = Math.max(0, Math.floor((maxTokens - markerTokens) * charsPerToken));
  return {
    text: `${text.slice(0, allowedChars)}${TRUNCATION_MARKER}`,
    truncated: true,
  };
}

export interface LoadedProjectContext {
  instructionsText: string;
  memoryText: string;
  leftOut: LeftOutEntry[];
}

/**
 * Sole reader/merger of project instruction & memory files (F-31).
 * Reads `ATHANGA.md`, `CLAUDE.md`, and `.athanga/memory/` ONLY when `project.trust === 'trusted'`.
 * Threads without a project or with an untrusted project receive nothing.
 */
export function loadProjectInstructionsAndMemory(
  project: ProjectContextInfo | null,
  options: {
    availableBudget: number;
    instructionsTokenCap?: number | undefined;
    memoryTokenCap?: number | undefined;
    charsPerToken: number;
  },
): LoadedProjectContext {
  const leftOut: LeftOutEntry[] = [];

  if (!project || !project.path) {
    return { instructionsText: '', memoryText: '', leftOut };
  }

  if (project.trust !== 'trusted') {
    leftOut.push({
      kind: 'instructions_untrusted',
      detail: 'Project is untrusted; instruction and memory files were not read.',
    });
    return { instructionsText: '', memoryText: '', leftOut };
  }

  let rootReal: string;
  try {
    rootReal = realpathSync(resolve(project.path));
  } catch {
    return { instructionsText: '', memoryText: '', leftOut };
  }

  const instrCap = Math.max(
    0,
    Math.min(
      options.instructionsTokenCap ?? DEFAULT_INSTRUCTIONS_TOKEN_CAP,
      Math.floor(options.availableBudget * INSTRUCTIONS_BUDGET_SHARE),
    ),
  );
  const memCap = Math.max(
    0,
    Math.min(
      options.memoryTokenCap ?? DEFAULT_MEMORY_TOKEN_CAP,
      Math.floor(options.availableBudget * MEMORY_BUDGET_SHARE),
    ),
  );

  // Instruction files: ATHANGA.md takes priority (listed first), CLAUDE.md for compatibility.
  const instructionChunks: string[] = [];
  for (const name of ['ATHANGA.md', 'CLAUDE.md']) {
    const content = safeReadProjectFile(rootReal, name, leftOut);
    if (content && content.trim().length > 0) {
      instructionChunks.push(`## Project instructions (${name})\n${content.trim()}`);
    }
  }

  let instructionsText = '';
  if (instructionChunks.length > 0) {
    const merged = instructionChunks.join('\n\n');
    const capped = truncateToTokenCap(merged, instrCap, options.charsPerToken);
    instructionsText = capped.text;
    if (capped.truncated) {
      leftOut.push({
        kind: 'instructions_truncated',
        detail: `Project instructions exceeded ${instrCap} token cap.`,
      });
    }
  }

  // Memory notes folder: .athanga/memory/ (read-only).
  const memoryChunks: string[] = [];
  const memoryDir = join(rootReal, '.athanga', 'memory');
  if (existsSync(memoryDir)) {
    try {
      const memDirReal = realpathSync(memoryDir);
      if (!isInsideRoot(rootReal, memDirReal)) {
        leftOut.push({ kind: 'symlink_escaped', detail: '.athanga/memory' });
      } else {
        const entries = readdirSync(memDirReal, { withFileTypes: true })
          .filter((d) => d.isFile() || d.isSymbolicLink())
          .map((d) => d.name)
          .sort((a, b) => a.localeCompare(b));

        for (const name of entries) {
          const relPath = join('.athanga', 'memory', name);
          if (isSecretFileName(relPath)) {
            leftOut.push({ kind: 'secret_file_skipped', detail: relPath });
            continue;
          }
          if (!name.toLowerCase().endsWith('.md') && !name.toLowerCase().endsWith('.txt')) {
            continue;
          }
          const content = safeReadProjectFile(rootReal, relPath, leftOut);
          if (content && content.trim().length > 0) {
            memoryChunks.push(`### Memory note (${name})\n${content.trim()}`);
          }
        }
      }
    } catch {
      // Ignore unreadable memory directory safely.
    }
  }

  let memoryText = '';
  if (memoryChunks.length > 0) {
    const merged = `## Project memory (.athanga/memory/)\n${memoryChunks.join('\n\n')}`;
    const capped = truncateToTokenCap(merged, memCap, options.charsPerToken);
    memoryText = capped.text;
    if (capped.truncated) {
      leftOut.push({
        kind: 'memory_truncated',
        detail: `Project memory exceeded ${memCap} token cap.`,
      });
    }
  }

  return { instructionsText, memoryText, leftOut };
}
