import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { CoreError } from '../router.js';
import type { FileAccess, FileEntry, FileReadResult, FileStat } from './types.js';

export const DEFAULT_MAX_TEXT_BYTES = 2 * 1024 * 1024; // 2 MB
const BINARY_PROBE_BYTES = 8 * 1024;
const DEFAULT_LIST_IGNORE = ['.git', 'node_modules'];

function normalizeForCheck(p: string): string {
  return process.platform === 'win32' ? p.toLowerCase() : p;
}

function isWithinRoot(rootReal: string, candidateReal: string): boolean {
  const rel = relative(normalizeForCheck(rootReal), normalizeForCheck(candidateReal));
  return rel.length === 0 || (!rel.startsWith('..') && !isAbsolute(rel));
}

/**
 * Single canonical path-containment check across Athanga (F-32, rule 3.2 #6).
 * - Resolves real paths including symlinks.
 * - For non-existent write targets, resolves the nearest existing ancestor so symlinked parent
 *   directories cannot escape `root`.
 * - Throws `CoreError('PATH_OUTSIDE_PROJECT', ...)` on any escape attempt.
 */
export function resolveInsideRoot(rootPath: string, targetPath: string): string {
  const rootReal = realpathSync(resolve(rootPath));
  const absoluteCandidate = isAbsolute(targetPath)
    ? resolve(targetPath)
    : resolve(rootReal, targetPath);

  if (existsSync(absoluteCandidate)) {
    const candidateReal = realpathSync(absoluteCandidate);
    if (!isWithinRoot(rootReal, candidateReal)) {
      throw new CoreError(
        'PATH_OUTSIDE_PROJECT',
        `Path "${targetPath}" resolves outside the project root.`,
      );
    }
    return candidateReal;
  }

  // Walk upward until an existing ancestor is found, then resolve its real path.
  const trailingParts: string[] = [];
  let cursor = absoluteCandidate;
  while (!existsSync(cursor)) {
    const parent = dirname(cursor);
    if (parent === cursor) {
      break;
    }
    trailingParts.unshift(cursor.slice(parent.length).replace(/^[\\/]+/, ''));
    cursor = parent;
  }

  let ancestorReal: string;
  try {
    ancestorReal = realpathSync(cursor);
  } catch {
    throw new CoreError(
      'PATH_OUTSIDE_PROJECT',
      `Path "${targetPath}" resolves outside the project root.`,
    );
  }

  if (!isWithinRoot(rootReal, ancestorReal)) {
    throw new CoreError(
      'PATH_OUTSIDE_PROJECT',
      `Path "${targetPath}" resolves outside the project root.`,
    );
  }

  const finalPath = resolve(ancestorReal, ...trailingParts);
  if (!isWithinRoot(rootReal, finalPath)) {
    throw new CoreError(
      'PATH_OUTSIDE_PROJECT',
      `Path "${targetPath}" resolves outside the project root.`,
    );
  }
  return finalPath;
}

function isBinaryBuffer(buf: Buffer): boolean {
  const sampleLen = Math.min(buf.length, BINARY_PROBE_BYTES);
  for (let i = 0; i < sampleLen; i += 1) {
    if (buf[i] === 0) {
      return true;
    }
  }
  return false;
}

function toRelativePosix(rootReal: string, absPath: string): string {
  return relative(rootReal, absPath).replace(/\\/g, '/');
}

/**
 * Safe project-scoped file access object (F-32).
 * Enforces `resolveInsideRoot()`, 2 MB text warning/cap, and binary-file refusal.
 */
export class SafeFileAccess implements FileAccess {
  readonly root: string;

  constructor(rootPath: string) {
    this.root = realpathSync(resolve(rootPath));
  }

  read(targetPath: string, options?: { maxBytes?: number | undefined }): FileReadResult {
    const abs = resolveInsideRoot(this.root, targetPath);
    if (!existsSync(abs)) {
      throw new CoreError('NOT_FOUND', `File not found: ${targetPath}`);
    }
    const st = lstatSync(abs);
    if (st.isDirectory()) {
      throw new CoreError('INVALID_PARAMS', `Path is a directory, not a file: ${targetPath}`);
    }

    const maxBytes = options?.maxBytes ?? DEFAULT_MAX_TEXT_BYTES;
    const raw = readFileSync(abs);
    if (isBinaryBuffer(raw)) {
      throw new CoreError(
        'INVALID_PARAMS',
        `File "${targetPath}" appears to be binary and cannot be opened as text.`,
      );
    }

    if (raw.byteLength > maxBytes) {
      const slice = raw.subarray(0, maxBytes).toString('utf8');
      return {
        path: toRelativePosix(this.root, abs),
        content: slice,
        bytes: raw.byteLength,
        truncated: true,
        warning: `File is ${raw.byteLength} bytes (over ${maxBytes}-byte limit); showing first ${maxBytes} bytes.`,
      };
    }

    return {
      path: toRelativePosix(this.root, abs),
      content: raw.toString('utf8'),
      bytes: raw.byteLength,
      truncated: false,
    };
  }

  write(targetPath: string, content: string): { path: string; bytes: number } {
    const abs = resolveInsideRoot(this.root, targetPath);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content, 'utf8');
    // Re-verify real path after write.
    const verified = resolveInsideRoot(this.root, abs);
    return {
      path: toRelativePosix(this.root, verified),
      bytes: Buffer.byteLength(content, 'utf8'),
    };
  }

  list(
    dirPath = '.',
    options?: { maxDepth?: number | undefined; ignore?: readonly string[] | undefined },
  ): FileEntry[] {
    const absDir = resolveInsideRoot(this.root, dirPath);
    if (!existsSync(absDir)) {
      throw new CoreError('NOT_FOUND', `Directory not found: ${dirPath}`);
    }
    const maxDepth = options?.maxDepth ?? 3;
    const ignoreSet = new Set(options?.ignore ?? DEFAULT_LIST_IGNORE);
    const results: FileEntry[] = [];

    const walk = (current: string, depth: number) => {
      const dirents = readdirSync(current, { withFileTypes: true }).sort((a, b) =>
        a.name.localeCompare(b.name),
      );
      for (const d of dirents) {
        if (ignoreSet.has(d.name)) {
          continue;
        }
        const full = join(current, d.name);
        let st;
        try {
          st = lstatSync(full);
        } catch {
          continue;
        }
        const kind: FileEntry['kind'] = st.isSymbolicLink()
          ? 'symlink'
          : st.isDirectory()
            ? 'directory'
            : st.isFile()
              ? 'file'
              : 'other';

        results.push({
          name: d.name,
          path: toRelativePosix(this.root, full),
          kind,
          size: st.size,
        });

        if (kind === 'directory' && depth < maxDepth) {
          walk(full, depth + 1);
        }
      }
    };

    walk(absDir, 1);
    return results;
  }

  stat(targetPath: string): FileStat {
    const abs = resolveInsideRoot(this.root, targetPath);
    if (!existsSync(abs)) {
      throw new CoreError('NOT_FOUND', `Path not found: ${targetPath}`);
    }
    const st = lstatSync(abs);
    const kind: FileStat['kind'] = st.isSymbolicLink()
      ? 'symlink'
      : st.isDirectory()
        ? 'directory'
        : st.isFile()
          ? 'file'
          : 'other';
    return {
      path: toRelativePosix(this.root, abs),
      kind,
      size: st.size,
      modifiedAt: st.mtime.toISOString(),
    };
  }

  delete(targetPath: string): void {
    const abs = resolveInsideRoot(this.root, targetPath);
    if (!existsSync(abs)) {
      throw new CoreError('NOT_FOUND', `File not found: ${targetPath}`);
    }
    unlinkSync(abs);
  }
}
