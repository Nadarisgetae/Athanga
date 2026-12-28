import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Redactor } from '@athanga/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { openDatabase } from '../src/db/database.js';
import { runMigrations } from '../src/db/migrations.js';
import { SettingsRepo } from '../src/db/repositories.js';
import { DirectEnvironment } from '../src/env/direct.js';
import { GitService } from '../src/env/git.js';
import { PermissionGuard } from '../src/permissions/guard.js';
import { buildM12SecretPatterns } from '../src/permissions/redaction-patterns.js';
import { AuditLogRepo, PermissionRulesRepo } from '../src/permissions/repositories.js';
import { createBuiltinTools, resolveBashShell } from '../src/tools/builtin.js';
import { ToolRegistry, trimToolOutput } from '../src/tools/registry.js';
import { assertSafePublicUrl, isBlockedIp, safeWebFetch } from '../src/tools/ssrf.js';
import { ReadTracker, type ToolContext } from '../src/tools/types.js';

const tempDirs: string[] = [];

function makeTempDir(prefix = 'athanga-tools space-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

function setupTools(
  opts: {
    autoApprove?: boolean;
    webFetchOptions?: Parameters<typeof createBuiltinTools>[0]['webFetchOptions'];
  } = {},
) {
  const projectDir = makeTempDir();
  const dbDir = makeTempDir('athanga-tools-db-');
  const opened = openDatabase(dbDir);
  runMigrations(opened.db, opened.backupsDir);
  const rules = new PermissionRulesRepo(opened.db);
  const audit = new AuditLogRepo(opened.db);
  const settings = new SettingsRepo(opened.db);
  const redactor = new Redactor(buildM12SecretPatterns());
  const guard = new PermissionGuard({ rules, audit, settings, redactor });
  const git = new GitService();
  const env = new DirectEnvironment(projectDir, git);

  const registry = new ToolRegistry({
    guard,
    redactor,
    approvalHook: opts.autoApprove
      ? {
          requestApproval: async () => 'allow_once',
        }
      : undefined,
  });
  for (const tool of createBuiltinTools({ git, webFetchOptions: opts.webFetchOptions })) {
    registry.register(tool);
  }

  const ctx: ToolContext = {
    projectId: null,
    env,
    readTracker: new ReadTracker(),
    todos: [],
    tainted: false,
  };

  const cleanup = async () => {
    await env.dispose();
    opened.close();
  };

  return { projectDir, env, git, guard, rules, audit, redactor, registry, ctx, cleanup };
}

describe('WP-11 M8 Tool registry & built-in tools', () => {
  it('runs Read, Glob, Grep, TodoWrite, Write, Edit, and Git through the pipeline on Windows paths with spaces', async () => {
    const s = setupTools({ autoApprove: true });
    try {
      // Write a new file inside a path with spaces.
      const w1 = await s.registry.invoke(
        'Write',
        {
          file_path: 'src/my file.ts',
          content: 'export const msg = "hello";\nexport const n = 1;\n',
        },
        s.ctx,
      );
      expect(w1.ok).toBe(true);

      // Read it back (marks ctx.tainted = true and records hash).
      const r1 = await s.registry.invoke('Read', { file_path: 'src/my file.ts' }, s.ctx);
      expect(r1.ok).toBe(true);
      expect(r1.untrusted).toBe(true);
      expect(r1.content).toContain('1: export const msg = "hello";');
      expect(s.ctx.tainted).toBe(true);

      // Glob & Grep find it.
      const g1 = await s.registry.invoke('Glob', { pattern: 'src/*.ts' }, s.ctx);
      expect(g1.ok).toBe(true);
      expect(g1.content).toContain('src/my file.ts');

      const gr1 = await s.registry.invoke('Grep', { pattern: 'export const msg' }, s.ctx);
      expect(gr1.ok).toBe(true);
      expect(gr1.content).toContain('export const msg');

      // Edit works after Read.
      const e1 = await s.registry.invoke(
        'Edit',
        { file_path: 'src/my file.ts', old_string: 'hello', new_string: 'athanga' },
        s.ctx,
      );
      expect(e1.ok).toBe(true);

      // External modification causes stale Edit AND stale Write overwrite to fail!
      writeFileSync(join(s.projectDir, 'src', 'my file.ts'), 'externally modified\n');
      const staleEdit = await s.registry.invoke(
        'Edit',
        { file_path: 'src/my file.ts', old_string: 'athanga', new_string: 'nope' },
        s.ctx,
      );
      expect(staleEdit.ok).toBe(false);
      expect(staleEdit.content).toMatch(/changed since/i);

      const staleWrite = await s.registry.invoke(
        'Write',
        { file_path: 'src/my file.ts', content: 'overwrite' },
        s.ctx,
      );
      expect(staleWrite.ok).toBe(false);
      expect(staleWrite.content).toMatch(/changed since/i);

      // Unread file cannot be edited.
      writeFileSync(join(s.projectDir, 'unread.txt'), 'abc');
      const unreadEdit = await s.registry.invoke(
        'Edit',
        { file_path: 'unread.txt', old_string: 'a', new_string: 'b' },
        s.ctx,
      );
      expect(unreadEdit.ok).toBe(false);
      expect(unreadEdit.content).toMatch(/reading it first/i);

      // TodoWrite updates context todo list.
      const td = await s.registry.invoke(
        'TodoWrite',
        { todos: [{ id: '1', content: 'Test tools', status: 'in_progress' }] },
        s.ctx,
      );
      expect(td.ok).toBe(true);
      expect(s.ctx.todos).toHaveLength(1);

      // Git read & write ops.
      await s.git.init(s.projectDir);
      const gs = await s.registry.invoke('Git', { action: 'status' }, s.ctx);
      expect(gs.ok).toBe(true);
      expect(gs.content).toContain('unread.txt');

      // Outside-project path refused.
      const outside = await s.registry.invoke('Read', { file_path: '../outside.txt' }, s.ctx);
      expect(outside.ok).toBe(false);
      expect(outside.content).toMatch(/outside the project root/i);

      // Invalid input returns readable error instead of crashing.
      const bad = await s.registry.invoke('Read', { wrong: 123 }, s.ctx);
      expect(bad.ok).toBe(false);
      expect(bad.content).toMatch(/Invalid input/i);

      // tools.setEnabled disables a tool cleanly.
      expect(s.registry.setEnabled('Glob', false)).toBe(true);
      const disabled = await s.registry.invoke('Glob', { pattern: '*' }, s.ctx);
      expect(disabled.ok).toBe(false);
      expect(disabled.content).toMatch(/disabled/i);
    } finally {
      await s.cleanup();
    }
  }, 20_000);

  it('enforces M12 guard (no write/bash/network without approval) and trims huge output at 16,000 chars', async () => {
    const s = setupTools({ autoApprove: false }); // no approval hook -> asks return ok:false
    try {
      const w = await s.registry.invoke(
        'Write',
        { file_path: 'blocked.txt', content: 'no' },
        s.ctx,
      );
      expect(w.ok).toBe(false);
      expect(w.content).toMatch(/Approval required/i);
      expect(existsSync(join(s.projectDir, 'blocked.txt'))).toBe(false);

      const b = await s.registry.invoke('Bash', { command: 'echo hi' }, s.ctx);
      expect(b.ok).toBe(false);
      expect(b.content).toMatch(/Approval required/i);

      const wf = await s.registry.invoke('WebFetch', { url: 'https://example.com' }, s.ctx);
      expect(wf.ok).toBe(false);
      expect(wf.content).toMatch(/Approval required/i);

      // Head+tail trimming at 16,000 chars.
      const huge = `HEAD_TAG_${'x'.repeat(25_000)}_TAIL_TAG`;
      const trimmed = trimToolOutput(huge, 16_000);
      expect(trimmed.truncated).toBe(true);
      expect(trimmed.text.length).toBeLessThanOrEqual(16_000);
      expect(trimmed.text).toContain('HEAD_TAG_');
      expect(trimmed.text).toContain('_TAIL_TAG');
      expect(trimmed.text).toContain('output trimmed');
    } finally {
      await s.cleanup();
    }
  });

  it('resolves Git Bash on Windows (with PowerShell fallback) and cancels Bash cleanly', async () => {
    const psFallback = resolveBashShell(['C:\\definitely-missing\\bash.exe'], 'win32');
    expect(psFallback.kind).toBe('powershell');
    const winShell = resolveBashShell();
    expect(['git-bash', 'powershell']).toContain(winShell.kind);

    const s = setupTools({ autoApprove: true });
    try {
      const quick = await s.registry.invoke('Bash', { command: 'echo athanga-ok' }, s.ctx);
      expect(quick.ok).toBe(true);
      expect(quick.content).toContain('athanga-ok');

      const ac = new AbortController();
      setTimeout(() => ac.abort(), 150);
      const stopped = await s.registry.invoke(
        'Bash',
        { command: 'sleep 20' },
        { ...s.ctx, signal: ac.signal },
      );
      expect(stopped.ok).toBe(false);
      expect(stopped.content).toMatch(/aborted/i);
    } finally {
      await s.cleanup();
    }
  }, 15_000);

  it('blocks SSRF local/private IPs and redirects in WebFetch and marks public results untrusted', async () => {
    expect(isBlockedIp('127.0.0.1')).toBe(true);
    expect(isBlockedIp('10.0.0.5')).toBe(true);
    expect(isBlockedIp('172.16.0.1')).toBe(true);
    expect(isBlockedIp('192.168.1.10')).toBe(true);
    expect(isBlockedIp('169.254.169.254')).toBe(true);
    expect(isBlockedIp('::1')).toBe(true);
    expect(isBlockedIp('::ffff:127.0.0.1')).toBe(true);
    expect(isBlockedIp('93.184.216.34')).toBe(false);

    await expect(assertSafePublicUrl('http://127.0.0.1:8080/secret')).rejects.toMatchObject({
      code: 'PERMISSION_DENIED',
    });
    await expect(assertSafePublicUrl('http://localhost/admin')).rejects.toMatchObject({
      code: 'PERMISSION_DENIED',
    });
    await expect(assertSafePublicUrl('file:///etc/passwd')).rejects.toMatchObject({
      code: 'PERMISSION_DENIED',
    });

    // Redirect from public host -> 127.0.0.1 MUST be blocked!
    await expect(
      safeWebFetch('https://public.example/start', {
        lookupFn: async () => [{ address: '93.184.216.34' }],
        fetchImpl: async () =>
          new Response('', {
            status: 302,
            headers: { location: 'http://127.0.0.1:9999/internal' },
          }),
      }),
    ).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });

    // Valid public fetch returns untrusted: true through ToolRegistry.
    const s = setupTools({
      autoApprove: true,
      webFetchOptions: {
        lookupFn: async () => [{ address: '93.184.216.34' }],
        fetchImpl: async () =>
          new Response('public page body', {
            status: 200,
            headers: { 'content-type': 'text/plain' },
          }),
      },
    });
    try {
      const res = await s.registry.invoke('WebFetch', { url: 'https://public.example/doc' }, s.ctx);
      expect(res.ok).toBe(true);
      expect(res.untrusted).toBe(true);
      expect(res.content).toContain('public page body');
      expect(s.ctx.tainted).toBe(true);
    } finally {
      await s.cleanup();
    }
  });
});
