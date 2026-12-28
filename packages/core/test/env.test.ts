import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { DirectEnvironment } from '../src/env/direct.js';
import { DEFAULT_MAX_TEXT_BYTES, SafeFileAccess, resolveInsideRoot } from '../src/env/files.js';
import { GitService } from '../src/env/git.js';
import { EnvManager } from '../src/env/manager.js';
import { FileWatcherService } from '../src/env/watcher.js';
import type { FileChangeEvent } from '../src/env/types.js';

const tempDirs: string[] = [];

function makeTempDir(prefix = 'athanga-env space-'): string {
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

describe('WP-10 M13-A Environments: Direct, GitService, files, watcher', () => {
  it('supports read/write/list/stat/delete on Windows paths with spaces and blocks escapes/symlinks', () => {
    const project = makeTempDir('athanga project spaces-');
    const outside = makeTempDir('athanga outside-');
    writeFileSync(join(outside, 'secret.txt'), 'OUTSIDE_DATA');

    const files = new SafeFileAccess(project);
    const written = files.write('src/hello world.txt', 'hello athanga');
    expect(written.path).toBe('src/hello world.txt');
    expect(files.read('src/hello world.txt')).toMatchObject({
      content: 'hello athanga',
      truncated: false,
    });
    expect(files.stat('src/hello world.txt').kind).toBe('file');
    expect(files.list('.', { maxDepth: 3 }).some((e) => e.path === 'src/hello world.txt')).toBe(
      true,
    );

    // Relative .. escape and absolute outside path refused.
    expect(() => files.read('../secret.txt')).toThrow(/outside the project root/i);
    expect(() => files.read(join(outside, 'secret.txt'))).toThrow(/outside the project root/i);
    expect(() => files.write('../evil.txt', 'nope')).toThrow(/outside the project root/i);

    try {
      resolveInsideRoot(project, '../secret.txt');
      expect.unreachable('should throw PATH_OUTSIDE_PROJECT');
    } catch (err) {
      expect((err as { code?: string }).code).toBe('PATH_OUTSIDE_PROJECT');
    }

    // Escaping symlink refused if OS allows creating symlinks.
    let linkOk = false;
    try {
      symlinkSync(join(outside, 'secret.txt'), join(project, 'escape-link.txt'));
      linkOk = true;
    } catch {
      // Windows without Developer Mode may disallow file symlinks.
    }
    if (linkOk) {
      expect(() => files.read('escape-link.txt')).toThrow(/outside the project root/i);
    }

    files.delete('src/hello world.txt');
    expect(existsSync(join(project, 'src', 'hello world.txt'))).toBe(false);
  });

  it('refuses binary files and truncates/warns above the 2 MB text limit', () => {
    const project = makeTempDir();
    const files = new SafeFileAccess(project);

    const binPath = join(project, 'image.bin');
    writeFileSync(binPath, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]));
    expect(() => files.read('image.bin')).toThrow(/binary/i);

    const bigPath = join(project, 'big.txt');
    writeFileSync(bigPath, 'A'.repeat(DEFAULT_MAX_TEXT_BYTES + 100));
    const readBig = files.read('big.txt');
    expect(readBig.truncated).toBe(true);
    expect(readBig.warning).toMatch(/limit/i);
    expect(readBig.content.length).toBe(DEFAULT_MAX_TEXT_BYTES);
  });

  it('cancels a running command in DirectEnvironment leaving no active process', async () => {
    const project = makeTempDir();
    const env = new DirectEnvironment(project, new GitService());
    try {
      const ac = new AbortController();
      const proc = env.exec(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], {
        signal: ac.signal,
      });
      await new Promise((r) => setTimeout(r, 120));
      ac.abort();
      const res = await proc.done;
      expect(res.aborted).toBe(true);
      await expect(env.openShell()).rejects.toMatchObject({ code: 'ENV_UNAVAILABLE' });
    } finally {
      await env.dispose();
    }
  });

  it('runs git init/add/commit/status/diff/log and reports missing git clearly', async () => {
    const missingGit = new GitService({ gitBinary: 'definitely-not-a-real-git-binary-xyz' });
    const missCheck = await missingGit.check(true);
    expect(missCheck.available).toBe(false);
    expect(missCheck.error).toMatch(/not installed/i);
    await expect(missingGit.status(makeTempDir())).rejects.toMatchObject({
      code: 'ENV_UNAVAILABLE',
    });

    const project = makeTempDir('athanga git space-');
    const git = new GitService();
    const check = await git.check(true);
    expect(check.available).toBe(true);

    await git.init(project);
    const files = new SafeFileAccess(project);
    files.write('hello.txt', 'v1\n');
    await git.add(project, ['hello.txt']);
    const env = new DirectEnvironment(project, git);
    try {
      const cfgUser = await env.execAndWait('git', ['config', 'user.email', 'test@athanga.local']);
      expect(cfgUser.exitCode).toBe(0);
      await env.execAndWait('git', ['config', 'user.name', 'Athanga Test']);

      const commitRes = await git.commit(project, 'initial commit');
      expect(commitRes.exitCode).toBe(0);
      expect((await git.status(project)).clean).toBe(true);

      files.write('hello.txt', 'v2\n');
      const st = await git.status(project);
      expect(st.clean).toBe(false);
      expect(await git.diff(project)).toContain('+v2');
      const log = await git.log(project, 5);
      expect(log[0]?.message).toBe('initial commit');
    } finally {
      await env.dispose();
    }
  }, 15_000);

  it('ignores .git and node_modules in FileWatcher and enforces folder grants in EnvManager', async () => {
    const project = makeTempDir();
    mkdirSync(join(project, 'node_modules', 'pkg'), { recursive: true });
    mkdirSync(join(project, '.git'), { recursive: true });

    const watcher = new FileWatcherService({ debounceMs: 40 });
    const seen: FileChangeEvent[] = [];
    const unsubscribe = watcher.subscribe(project, (ev) => seen.push(ev));
    try {
      writeFileSync(join(project, 'node_modules', 'pkg', 'index.js'), 'ignored');
      writeFileSync(join(project, '.git', 'HEAD'), 'ignored');
      writeFileSync(join(project, 'visible.txt'), 'tracked');
      await new Promise((r) => setTimeout(r, 300));
    } finally {
      unsubscribe();
      watcher.closeAll();
    }

    expect(seen.some((e) => e.path.includes('visible.txt'))).toBe(true);
    expect(seen.some((e) => e.path.includes('node_modules'))).toBe(false);
    expect(seen.some((e) => e.path.includes('.git'))).toBe(false);

    // Folder grants (F-02): refuse ungranted folders, allow granted folders.
    const granted = new Set<string>();
    const manager = new EnvManager({
      isFolderGranted: (p) => granted.has(p),
    });
    expect(() => manager.getEnvironment(project)).toThrow(/not been granted/i);
    granted.add(project);
    const env = manager.getEnvironment(project);
    expect(env.kind).toBe('direct');
    expect(manager.policy.selectKind({ root: project })).toBe('direct');
    await manager.disposeAll();
  });
});
