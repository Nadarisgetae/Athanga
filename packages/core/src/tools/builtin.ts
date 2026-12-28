import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { spawnManaged } from '@athanga/shared/process';
import { rgPath } from '@vscode/ripgrep';
import { resolveInsideRoot } from '../env/files.js';
import { GitService } from '../env/git.js';
import { isSecretFileName } from '../context/instructions.js';
import { safeWebFetch, type SafeWebFetchOptions } from './ssrf.js';
import type { TodoItem, Tool, ToolContext, ToolResult } from './types.js';

const GIT_BASH_CANDIDATES = [
  'C:\\Program Files\\Git\\bin\\bash.exe',
  'C:\\Program Files (x86)\\Git\\bin\\bash.exe',
];

export interface ResolvedShell {
  readonly kind: 'git-bash' | 'powershell' | 'sh';
  readonly binary: string;
  buildArgs(command: string): string[];
}

/**
 * Resolves the shell used by `Bash`:
 * - On Windows: Git Bash if installed, else PowerShell (`powershell.exe -NoProfile -Command`).
 * - On POSIX: `/bin/sh -c`.
 */
export function resolveBashShell(
  candidates: readonly string[] = GIT_BASH_CANDIDATES,
  platform: NodeJS.Platform = process.platform,
): ResolvedShell {
  if (platform === 'win32') {
    for (const candidate of candidates) {
      if (existsSync(candidate)) {
        return {
          kind: 'git-bash',
          binary: candidate,
          buildArgs: (cmd) => ['-c', cmd],
        };
      }
    }
    return {
      kind: 'powershell',
      binary: 'powershell.exe',
      buildArgs: (cmd) => ['-NoProfile', '-NonInteractive', '-Command', cmd],
    };
  }
  return {
    kind: 'sh',
    binary: '/bin/sh',
    buildArgs: (cmd) => ['-c', cmd],
  };
}

function sha256(content: string): string {
  return createHash('sha256').update(content, 'utf8').digest('hex');
}

function globToRegExp(pattern: string): RegExp {
  const norm = pattern.replace(/\\/g, '/');
  let re = '^';
  for (let i = 0; i < norm.length; i += 1) {
    const ch = norm[i]!;
    if (ch === '*' && norm[i + 1] === '*') {
      if (norm[i + 2] === '/') {
        re += '(?:.*/)?';
        i += 2;
      } else {
        re += '.*';
        i += 1;
      }
    } else if (ch === '*') {
      re += '[^/]*';
    } else if (ch === '?') {
      re += '[^/]';
    } else if ('.+^${}()|[]\\'.includes(ch)) {
      re += `\\${ch}`;
    } else {
      re += ch;
    }
  }
  re += '$';
  return new RegExp(re, process.platform === 'win32' ? 'i' : '');
}

function safeClassifyPath(
  ctx: ToolContext,
  rawPath: string,
  baseRisk: 'read' | 'write',
): { riskTier: 'read' | 'read_secret' | 'write'; target: string; targetOutsideProject: boolean } {
  let outside = false;
  try {
    resolveInsideRoot(ctx.env.root, rawPath);
  } catch {
    outside = true;
  }
  const secret = isSecretFileName(rawPath);
  return {
    riskTier: baseRisk === 'read' && secret ? 'read_secret' : baseRisk,
    target: rawPath,
    targetOutsideProject: outside,
  };
}

export interface BuiltinToolsOptions {
  readonly git?: GitService | undefined;
  readonly webFetchOptions?: SafeWebFetchOptions | undefined;
  readonly ripgrepPath?: string | undefined;
  readonly bashShell?: ResolvedShell | undefined;
}

/**
 * Creates all 9 Claude Code–compatible built-in tools (M8, WP-11):
 * Read group: `Read`, `Glob`, `Grep`, `TodoWrite`, `Git` (read ops).
 * Change/network group: `Write`, `Edit`, `Bash`, `Git` (`add`/`commit`), `WebFetch`.
 */
export function createBuiltinTools(options: BuiltinToolsOptions = {}): Tool[] {
  const git = options.git ?? new GitService();
  const rgBinary = options.ripgrepPath ?? rgPath;
  const shell = options.bashShell ?? resolveBashShell();

  const readTool: Tool = {
    name: 'Read',
    description: 'Read a text file inside the project (whole file or line slice via offset/limit).',
    risk: 'read',
    source: 'builtin',
    inputSchema: {
      type: 'object',
      properties: {
        file_path: { type: 'string' },
        offset: { type: 'integer', minimum: 1 },
        limit: { type: 'integer', minimum: 1 },
      },
      required: ['file_path'],
    },
    classifyGuard: (input, ctx) => safeClassifyPath(ctx, String(input['file_path'] ?? ''), 'read'),
    run: async (input, ctx): Promise<ToolResult> => {
      const filePath = String(input['file_path'] ?? '');
      const abs = resolveInsideRoot(ctx.env.root, filePath);
      const res = ctx.env.files.read(filePath);
      // Record full file hash for Edit / overwrite staleness checks.
      if (!res.truncated) {
        ctx.readTracker.record(abs, sha256(res.content));
      } else {
        ctx.readTracker.record(abs, sha256(readFileSync(abs, 'utf8')));
      }

      const offset = typeof input['offset'] === 'number' ? input['offset'] : 1;
      const limit = typeof input['limit'] === 'number' ? input['limit'] : undefined;
      const lines = res.content.split(/\r?\n/);
      const slice =
        limit !== undefined ? lines.slice(offset - 1, offset - 1 + limit) : lines.slice(offset - 1);
      const numbered = slice.map((l, i) => `${offset + i}: ${l}`).join('\n');
      const output = res.warning ? `[Warning: ${res.warning}]\n${numbered}` : numbered;
      return { ok: true, content: output, untrusted: true, truncated: res.truncated };
    },
  };

  const globTool: Tool = {
    name: 'Glob',
    description: 'Find files matching a glob pattern inside the project root.',
    risk: 'read',
    source: 'builtin',
    inputSchema: {
      type: 'object',
      properties: {
        pattern: { type: 'string' },
        path: { type: 'string' },
      },
      required: ['pattern'],
    },
    classifyGuard: (input, ctx) => safeClassifyPath(ctx, String(input['path'] ?? '.'), 'read'),
    run: async (input, ctx): Promise<ToolResult> => {
      const pattern = String(input['pattern'] ?? '*');
      const baseDir = String(input['path'] ?? '.');
      const entries = ctx.env.files.list(baseDir, { maxDepth: 12 });
      const regex = globToRegExp(pattern);
      const matches = entries
        .filter((e) => e.kind === 'file' && regex.test(e.path))
        .map((e) => e.path);
      return {
        ok: true,
        content: matches.length > 0 ? matches.join('\n') : '(no matching files)',
        untrusted: true,
      };
    },
  };

  const grepTool: Tool = {
    name: 'Grep',
    description: 'Search text or regex inside project files using bundled ripgrep.',
    risk: 'read',
    source: 'builtin',
    inputSchema: {
      type: 'object',
      properties: {
        pattern: { type: 'string' },
        path: { type: 'string' },
        glob: { type: 'string' },
        case_insensitive: { type: 'boolean' },
      },
      required: ['pattern'],
    },
    classifyGuard: (input, ctx) => safeClassifyPath(ctx, String(input['path'] ?? '.'), 'read'),
    run: async (input, ctx): Promise<ToolResult> => {
      const pattern = String(input['pattern'] ?? '');
      const relPath = String(input['path'] ?? '.');
      const absTarget = resolveInsideRoot(ctx.env.root, relPath);
      const args = [
        '--line-number',
        '--no-heading',
        '--color',
        'never',
        '--glob',
        '!.git',
        '--glob',
        '!node_modules',
      ];
      if (input['case_insensitive'] === true) {
        args.push('-i');
      }
      if (typeof input['glob'] === 'string' && input['glob'].length > 0) {
        args.push('--glob', input['glob']);
      }
      args.push('--', pattern, absTarget);

      try {
        const res = await spawnManaged(rgBinary, args, {
          cwd: ctx.env.root,
          timeoutMs: 15_000,
          signal: ctx.signal,
          shell: false,
        }).done;
        if (res.exitCode === 0) {
          return { ok: true, content: res.stdout.trim() || '(no matches)', untrusted: true };
        }
        if (res.exitCode === 1) {
          return { ok: true, content: '(no matches)', untrusted: true };
        }
        return { ok: false, content: res.stderr.trim() || 'Grep failed', untrusted: false };
      } catch {
        // Pure-JS fallback if bundled rg binary cannot be executed.
        const flags = input['case_insensitive'] === true ? 'i' : '';
        const re = new RegExp(pattern, flags);
        const hits: string[] = [];
        for (const entry of ctx.env.files.list(relPath, { maxDepth: 10 })) {
          if (entry.kind !== 'file' || hits.length >= 200) continue;
          try {
            const read = ctx.env.files.read(entry.path);
            const lines = read.content.split(/\r?\n/);
            for (let i = 0; i < lines.length; i += 1) {
              if (re.test(lines[i] ?? '')) {
                hits.push(`${entry.path}:${i + 1}:${lines[i]}`);
                if (hits.length >= 200) break;
              }
            }
          } catch {
            // Skip binary/unreadable files.
          }
        }
        return {
          ok: true,
          content: hits.length > 0 ? hits.join('\n') : '(no matches)',
          untrusted: true,
        };
      }
    },
  };

  const todoWriteTool: Tool = {
    name: 'TodoWrite',
    description: 'Update the structured task list for this run/session.',
    risk: 'read',
    source: 'builtin',
    inputSchema: {
      type: 'object',
      properties: {
        todos: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              id: { type: 'string' },
              content: { type: 'string' },
              status: { type: 'string', enum: ['pending', 'in_progress', 'completed'] },
            },
            required: ['id', 'content', 'status'],
          },
        },
      },
      required: ['todos'],
    },
    run: async (input, ctx): Promise<ToolResult> => {
      const items = (Array.isArray(input['todos']) ? input['todos'] : []) as TodoItem[];
      ctx.todos.length = 0;
      for (const item of items) {
        ctx.todos.push({ id: item.id, content: item.content, status: item.status });
      }
      const summary = ctx.todos.map((t) => `[${t.status}] ${t.id}: ${t.content}`).join('\n');
      return { ok: true, content: summary || '(empty task list)', untrusted: false };
    },
  };

  const gitTool: Tool = {
    name: 'Git',
    description:
      'Run git operations: status, diff, log (read) or add, commit (write, separately approved).',
    risk: 'read',
    source: 'builtin',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['status', 'diff', 'log', 'add', 'commit'] },
        paths: { type: 'array', items: { type: 'string' } },
        message: { type: 'string' },
        staged: { type: 'boolean' },
        limit: { type: 'integer', minimum: 1, maximum: 200 },
      },
      required: ['action'],
    },
    classifyGuard: (input) => {
      const action = String(input['action'] ?? 'status');
      const isWrite = action === 'add' || action === 'commit';
      return {
        riskTier: isWrite ? 'write' : 'read',
        target:
          action === 'commit'
            ? `git commit -m ${String(input['message'] ?? '')}`
            : action === 'add'
              ? `git add ${Array.isArray(input['paths']) ? input['paths'].join(' ') : ''}`
              : `git ${action}`,
      };
    },
    run: async (input, ctx): Promise<ToolResult> => {
      const action = String(input['action'] ?? 'status');
      switch (action) {
        case 'status': {
          const st = await git.status(ctx.env.root);
          return { ok: true, content: JSON.stringify(st, null, 2), untrusted: true };
        }
        case 'diff': {
          const diff = await git.diff(ctx.env.root, {
            staged: input['staged'] === true,
          });
          return { ok: true, content: diff || '(no diff)', untrusted: true };
        }
        case 'log': {
          const commits = await git.log(
            ctx.env.root,
            typeof input['limit'] === 'number' ? input['limit'] : 10,
          );
          return { ok: true, content: JSON.stringify(commits, null, 2), untrusted: true };
        }
        case 'add': {
          const paths = Array.isArray(input['paths']) ? input['paths'].map((p) => String(p)) : [];
          await git.add(ctx.env.root, paths);
          return { ok: true, content: `Staged ${paths.length} path(s).`, untrusted: false };
        }
        case 'commit': {
          const msg = String(input['message'] ?? '').trim();
          if (!msg) {
            return { ok: false, content: 'Commit message is required.', untrusted: false };
          }
          const res = await git.commit(ctx.env.root, msg);
          return { ok: res.exitCode === 0, content: res.output, untrusted: false };
        }
        default:
          return { ok: false, content: `Unsupported git action: ${action}`, untrusted: false };
      }
    },
  };

  const writeTool: Tool = {
    name: 'Write',
    description:
      'Create a new file or overwrite an existing file (overwriting requires reading it first and fails if changed since).',
    risk: 'write',
    source: 'builtin',
    inputSchema: {
      type: 'object',
      properties: {
        file_path: { type: 'string' },
        content: { type: 'string' },
      },
      required: ['file_path', 'content'],
    },
    classifyGuard: (input, ctx) => safeClassifyPath(ctx, String(input['file_path'] ?? ''), 'write'),
    run: async (input, ctx): Promise<ToolResult> => {
      const filePath = String(input['file_path'] ?? '');
      const content = String(input['content'] ?? '');
      const abs = resolveInsideRoot(ctx.env.root, filePath);

      if (existsSync(abs)) {
        const expectedHash = ctx.readTracker.get(abs);
        if (!expectedHash) {
          return {
            ok: false,
            content: `Refusing to overwrite existing file "${filePath}" without reading it first.`,
            untrusted: false,
          };
        }
        const currentHash = sha256(readFileSync(abs, 'utf8'));
        if (currentHash !== expectedHash) {
          return {
            ok: false,
            content: `File "${filePath}" changed since it was last read. Read it again before overwriting.`,
            untrusted: false,
          };
        }
      }

      const written = ctx.env.files.write(filePath, content);
      ctx.readTracker.record(abs, sha256(content));
      return {
        ok: true,
        content: `Wrote ${written.bytes} bytes to ${written.path}.`,
        untrusted: false,
      };
    },
  };

  const editTool: Tool = {
    name: 'Edit',
    description:
      'Replace exact text inside a file (requires reading the file first and fails if changed since).',
    risk: 'write',
    source: 'builtin',
    inputSchema: {
      type: 'object',
      properties: {
        file_path: { type: 'string' },
        old_string: { type: 'string' },
        new_string: { type: 'string' },
        replace_all: { type: 'boolean' },
      },
      required: ['file_path', 'old_string', 'new_string'],
    },
    classifyGuard: (input, ctx) => safeClassifyPath(ctx, String(input['file_path'] ?? ''), 'write'),
    run: async (input, ctx): Promise<ToolResult> => {
      const filePath = String(input['file_path'] ?? '');
      const oldString = String(input['old_string'] ?? '');
      const newString = String(input['new_string'] ?? '');
      const replaceAll = input['replace_all'] === true;

      if (oldString.length === 0) {
        return { ok: false, content: 'old_string cannot be empty.', untrusted: false };
      }

      const abs = resolveInsideRoot(ctx.env.root, filePath);
      const expectedHash = ctx.readTracker.get(abs);
      if (!expectedHash) {
        return {
          ok: false,
          content: `Cannot edit "${filePath}" before reading it first.`,
          untrusted: false,
        };
      }
      if (!existsSync(abs)) {
        return { ok: false, content: `File not found: ${filePath}`, untrusted: false };
      }
      const currentContent = readFileSync(abs, 'utf8');
      if (sha256(currentContent) !== expectedHash) {
        return {
          ok: false,
          content: `File "${filePath}" changed since it was last read. Read it again before editing.`,
          untrusted: false,
        };
      }

      const occurrences = currentContent.split(oldString).length - 1;
      if (occurrences === 0) {
        return { ok: false, content: `old_string not found in "${filePath}".`, untrusted: false };
      }
      if (!replaceAll && occurrences > 1) {
        return {
          ok: false,
          content: `old_string appears ${occurrences} times in "${filePath}". Pass replace_all: true or provide more context.`,
          untrusted: false,
        };
      }

      const updated = replaceAll
        ? currentContent.split(oldString).join(newString)
        : currentContent.replace(oldString, () => newString);
      ctx.env.files.write(filePath, updated);
      ctx.readTracker.record(abs, sha256(updated));
      return {
        ok: true,
        content: `Edited ${filePath} (${replaceAll ? occurrences : 1} replacement(s)).`,
        untrusted: false,
      };
    },
  };

  const bashTool: Tool = {
    name: 'Bash',
    description:
      'Run a shell command inside the project root (Git Bash if installed on Windows, else PowerShell).',
    risk: 'execute',
    source: 'builtin',
    inputSchema: {
      type: 'object',
      properties: {
        command: { type: 'string' },
        timeout_ms: { type: 'integer', minimum: 100, maximum: 300_000 },
      },
      required: ['command'],
    },
    classifyGuard: (input) => ({
      riskTier: 'execute',
      target: String(input['command'] ?? ''),
    }),
    run: async (input, ctx): Promise<ToolResult> => {
      const command = String(input['command'] ?? '');
      const timeoutMs = typeof input['timeout_ms'] === 'number' ? input['timeout_ms'] : 60_000;
      const proc = ctx.env.exec(shell.binary, shell.buildArgs(command), {
        timeoutMs,
        signal: ctx.signal,
        shell: false,
      });
      proc.child.stdout?.on('data', (chunk: string) => ctx.onOutput?.({ stream: 'stdout', chunk }));
      proc.child.stderr?.on('data', (chunk: string) => ctx.onOutput?.({ stream: 'stderr', chunk }));
      const res = await proc.done;
      const combined = [res.stdout, res.stderr].filter((s) => s.length > 0).join('\n');
      if (res.aborted) {
        return {
          ok: false,
          content: `Command aborted.\n${combined}`.trim(),
          untrusted: true,
        };
      }
      if (res.timedOut) {
        return {
          ok: false,
          content: `Command timed out after ${timeoutMs} ms.\n${combined}`.trim(),
          untrusted: true,
        };
      }
      return {
        ok: res.exitCode === 0,
        content: `Exit code: ${res.exitCode ?? 'null'} (${shell.kind})\n${combined}`.trim(),
        untrusted: true,
      };
    },
  };

  const webFetchTool: Tool = {
    name: 'WebFetch',
    description:
      'Fetch a public http/https URL. Blocks local/private network addresses (including after redirects). Output is untrusted data.',
    risk: 'network',
    source: 'builtin',
    inputSchema: {
      type: 'object',
      properties: {
        url: { type: 'string' },
      },
      required: ['url'],
    },
    classifyGuard: (input) => ({
      riskTier: 'network',
      target: String(input['url'] ?? ''),
    }),
    run: async (input, ctx): Promise<ToolResult> => {
      const url = String(input['url'] ?? '');
      const res = await safeWebFetch(url, {
        ...options.webFetchOptions,
        signal: ctx.signal,
      });
      return {
        ok: res.status >= 200 && res.status < 400,
        content: `URL: ${res.url}\nStatus: ${res.status}\nContent-Type: ${res.contentType}\n\n${res.body}`,
        untrusted: true,
      };
    },
  };

  return [
    readTool,
    globTool,
    grepTool,
    todoWriteTool,
    gitTool,
    writeTool,
    editTool,
    bashTool,
    webFetchTool,
  ];
}
