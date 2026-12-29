import { createHash } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
} from 'node:fs';
import { isAbsolute, join, relative, resolve, win32 } from 'node:path';
import { CoreError } from '../router.js';
import {
  MAX_PLUGIN_DEPTH,
  MAX_PLUGIN_FILE_BYTES,
  MAX_PLUGIN_FILES,
  MAX_PLUGIN_TOTAL_BYTES,
  type PluginSkippedCounts,
} from './types.js';

const WINDOWS_RESERVED_BASENAMES = new Set([
  'CON',
  'PRN',
  'AUX',
  'NUL',
  'COM1',
  'COM2',
  'COM3',
  'COM4',
  'COM5',
  'COM6',
  'COM7',
  'COM8',
  'COM9',
  'LPT1',
  'LPT2',
  'LPT3',
  'LPT4',
  'LPT5',
  'LPT6',
  'LPT7',
  'LPT8',
  'LPT9',
]);

const STAGING_TTL_MS = 60 * 60 * 1_000;

/**
 * Adds the Windows extended-length prefix (`\\?\`) when a path approaches MAX_PATH so deep
 * directories and long file names do not fail on legacy Windows APIs.
 */
export function toFsLongPath(p: string): string {
  const abs = resolve(p);
  if (process.platform !== 'win32') {
    return abs;
  }
  if (abs.startsWith('\\\\?\\')) {
    return abs;
  }
  if (abs.length < 240) {
    return abs;
  }
  if (abs.startsWith('\\\\')) {
    return `\\\\?\\UNC\\${abs.slice(2)}`;
  }
  return `\\\\?\\${win32.normalize(abs)}`;
}

/**
 * Rejects unsafe relative path segments (Windows reserved names, trailing dots/spaces,
 * illegal filename chars, traversal).
 */
export function validateSafeSegmentName(segment: string): void {
  if (segment.length === 0 || segment === '.' || segment === '..') {
    throw new CoreError('PATH_OUTSIDE_PROJECT', `Unsafe path segment "${segment}" in plugin.`);
  }
  if (segment.endsWith('.') || segment.endsWith(' ')) {
    throw new CoreError(
      'INVALID_PARAMS',
      `Invalid plugin path segment "${segment}": cannot end with a dot or space on Windows.`,
    );
  }
  if (/[<>:"|?*\0]/.test(segment)) {
    throw new CoreError(
      'INVALID_PARAMS',
      `Invalid plugin path segment "${segment}": contains illegal filename characters.`,
    );
  }
  const stem = segment.split('.')[0]?.toUpperCase() ?? '';
  if (WINDOWS_RESERVED_BASENAMES.has(stem)) {
    throw new CoreError(
      'INVALID_PARAMS',
      `Invalid plugin path segment "${segment}": reserved Windows device name.`,
    );
  }
}

export function isPathInside(rootReal: string, candidateReal: string): boolean {
  const normalize = (p: string) => {
    const stripped = p.startsWith('\\\\?\\') ? p.slice(4) : p;
    return process.platform === 'win32' ? stripped.toLowerCase() : stripped;
  };
  const r = normalize(resolve(rootReal));
  const c = normalize(resolve(candidateReal));
  const rel = relative(r, c);
  return rel.length === 0 || (!rel.startsWith('..') && !isAbsolute(rel));
}

export interface StagedCopyResult {
  fileCount: number;
  totalBytes: number;
  skippedCounts: PluginSkippedCounts;
  contentHash: string;
}

/**
 * Safely copies a plugin source directory into `stagingDir` with zero child processes.
 * - Skips `.git` and `node_modules`.
 * - Rejects symlinks/junctions escaping the source root or dangling targets.
 * - Enforces file count, single-file size, total size, and directory depth caps.
 * - Validates Windows reserved names, trailing dots/spaces, and illegal chars.
 * - Handles paths with spaces and long paths (`\\?\`).
 */
export function copyPluginToStaging(sourceDir: string, stagingDir: string): StagedCopyResult {
  const fsSource = toFsLongPath(sourceDir);
  if (!existsSync(fsSource)) {
    throw new CoreError('NOT_FOUND', `Plugin folder not found: ${sourceDir}`);
  }
  const sourceStat = statSync(fsSource);
  if (!sourceStat.isDirectory()) {
    throw new CoreError('INVALID_PARAMS', `Plugin path is not a folder: ${sourceDir}`);
  }

  const rootReal = realpathSync(fsSource);
  const skippedCounts: PluginSkippedCounts = { git: 0, nodeModules: 0 };
  let fileCount = 0;
  let totalBytes = 0;

  mkdirSync(toFsLongPath(stagingDir), { recursive: true });

  const walk = (srcCurrent: string, dstCurrent: string, depth: number): void => {
    if (depth > MAX_PLUGIN_DEPTH) {
      throw new CoreError(
        'INVALID_PARAMS',
        `Plugin exceeds maximum directory depth of ${MAX_PLUGIN_DEPTH}.`,
      );
    }

    const entries = readdirSync(toFsLongPath(srcCurrent)).sort((a, b) => a.localeCompare(b));
    for (const entry of entries) {
      if (entry === '.git') {
        skippedCounts.git += 1;
        continue;
      }
      if (entry === 'node_modules') {
        skippedCounts.nodeModules += 1;
        continue;
      }

      validateSafeSegmentName(entry);

      const srcItem = join(srcCurrent, entry);
      const dstItem = join(dstCurrent, entry);
      const lstat = lstatSync(toFsLongPath(srcItem));

      if (lstat.isSymbolicLink()) {
        const relName = relative(rootReal, srcItem).replace(/\\/g, '/');
        let targetReal: string;
        try {
          targetReal = realpathSync(toFsLongPath(srcItem));
        } catch {
          throw new CoreError(
            'PATH_OUTSIDE_PROJECT',
            `Plugin contains a broken symlink: "${relName}".`,
          );
        }
        if (!isPathInside(rootReal, targetReal)) {
          throw new CoreError(
            'PATH_OUTSIDE_PROJECT',
            `Plugin symlink escapes plugin folder: "${relName}".`,
          );
        }
        throw new CoreError(
          'PATH_OUTSIDE_PROJECT',
          `Plugin symlinks are not allowed: "${relName}".`,
        );
      }

      if (lstat.isDirectory()) {
        mkdirSync(toFsLongPath(dstItem), { recursive: true });
        walk(srcItem, dstItem, depth + 1);
      } else if (lstat.isFile()) {
        copyCheckedFile(srcItem, dstItem, lstat.size);
      }
    }
  };

  const copyCheckedFile = (srcFile: string, dstFile: string, size: number): void => {
    fileCount += 1;
    if (fileCount > MAX_PLUGIN_FILES) {
      throw new CoreError(
        'INVALID_PARAMS',
        `Plugin exceeds maximum file count of ${MAX_PLUGIN_FILES}.`,
      );
    }
    if (size > MAX_PLUGIN_FILE_BYTES) {
      throw new CoreError(
        'INVALID_PARAMS',
        `Plugin file "${relative(rootReal, srcFile).replace(/\\/g, '/')}" exceeds max file size (${MAX_PLUGIN_FILE_BYTES} bytes).`,
      );
    }
    totalBytes += size;
    if (totalBytes > MAX_PLUGIN_TOTAL_BYTES) {
      throw new CoreError(
        'INVALID_PARAMS',
        `Plugin exceeds maximum total size of ${MAX_PLUGIN_TOTAL_BYTES} bytes.`,
      );
    }
    copyFileSync(toFsLongPath(srcFile), toFsLongPath(dstFile));
  };

  try {
    walk(rootReal, stagingDir, 0);
  } catch (err) {
    rmSync(toFsLongPath(stagingDir), { recursive: true, force: true });
    throw err;
  }

  const contentHash = hashDirectory(stagingDir);
  return { fileCount, totalBytes, skippedCounts, contentHash };
}

/**
 * Computes a deterministic SHA-256 hash over every relative file path and byte sequence
 * inside `dirPath`. Used both to preview content and to detect tampering before install.
 */
export function hashDirectory(dirPath: string): string {
  const fsDir = toFsLongPath(dirPath);
  if (!existsSync(fsDir)) {
    throw new CoreError('NOT_FOUND', `Directory not found: ${dirPath}`);
  }
  const hash = createHash('sha256');
  const files: string[] = [];

  const collect = (cur: string): void => {
    const entries = readdirSync(toFsLongPath(cur)).sort((a, b) => a.localeCompare(b));
    for (const entry of entries) {
      const full = join(cur, entry);
      const lstat = lstatSync(toFsLongPath(full));
      if (lstat.isSymbolicLink()) {
        throw new CoreError(
          'PATH_OUTSIDE_PROJECT',
          `Unexpected symlink in staged plugin: ${entry}`,
        );
      }
      if (lstat.isDirectory()) {
        collect(full);
      } else if (lstat.isFile()) {
        files.push(full);
      }
    }
  };

  collect(dirPath);
  files.sort((a, b) =>
    relative(dirPath, a)
      .replace(/\\/g, '/')
      .localeCompare(relative(dirPath, b).replace(/\\/g, '/')),
  );

  for (const full of files) {
    const rel = relative(dirPath, full).replace(/\\/g, '/');
    const bytes = readFileSync(toFsLongPath(full));
    hash.update(`file:${rel}:${bytes.length}\n`);
    hash.update(bytes);
    hash.update('\n');
  }
  return hash.digest('hex');
}

/** Moves a verified staging folder atomically into `<pluginsDir>/<name>/<version>`. */
export function moveStagingToInstall(stagingDir: string, installDir: string): void {
  const fsStaging = toFsLongPath(stagingDir);
  const fsInstall = toFsLongPath(installDir);
  const parentDir = resolve(installDir, '..');
  mkdirSync(toFsLongPath(parentDir), { recursive: true });
  if (existsSync(fsInstall)) {
    rmSync(fsInstall, { recursive: true, force: true });
  }
  renameSync(fsStaging, fsInstall);
}

/** Removes abandoned staging folders older than `ttlMs` (default 1 hour). */
export function cleanupStaleStaging(stagingRootDir: string, ttlMs = STAGING_TTL_MS): number {
  const fsRoot = toFsLongPath(stagingRootDir);
  if (!existsSync(fsRoot)) {
    return 0;
  }
  const now = Date.now();
  let removed = 0;
  for (const entry of readdirSync(fsRoot)) {
    const full = join(stagingRootDir, entry);
    try {
      const st = statSync(toFsLongPath(full));
      if (now - st.mtimeMs >= ttlMs) {
        rmSync(toFsLongPath(full), { recursive: true, force: true });
        removed += 1;
      }
    } catch {
      // Ignore transient cleanup failures.
    }
  }
  return removed;
}
