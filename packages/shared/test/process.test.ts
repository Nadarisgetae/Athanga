import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { cleanEnv, killTree, spawnManaged } from '../src/helpers/process.js';

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

async function waitForExit(pid: number, timeoutMs = 5000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) {
      return true;
    }
    await new Promise((r) => setTimeout(r, 50));
  }
  return !isPidAlive(pid);
}

describe('ProcessManager', () => {
  it('filters out unrequested environment variables', () => {
    const cleaned = cleanEnv(
      ['PATH', 'SAFE_VAR'],
      {
        Path: 'C:\\Windows',
        SAFE_VAR: 'allowed',
        SECRET_API_KEY: 'must-not-leak',
      },
      { EXTRA: 'ok' },
    );

    expect(cleaned['SECRET_API_KEY']).toBeUndefined();
    expect(cleaned['SAFE_VAR']).toBe('allowed');
    expect(cleaned['EXTRA']).toBe('ok');
    if (process.platform === 'win32') {
      expect(cleaned['Path']).toBe('C:\\Windows');
    }
  });

  it('runs a command inside a directory whose path contains spaces', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'athanga space test '));
    try {
      const managed = spawnManaged(process.execPath, ['-e', 'console.log(process.cwd())'], {
        cwd: dir,
      });
      const result = await managed.done;
      expect(result.exitCode).toBe(0);
      expect(result.stdout.trim()).toBe(dir);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('kills both parent and grandchild processes on abort', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'athanga-tree-'));
    const pidFile = join(dir, 'grandchild.pid');
    let grandchildPid = 0;

    const parentScript = `
      const { spawn } = require('node:child_process');
      const { writeFileSync } = require('node:fs');
      const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
      writeFileSync(${JSON.stringify(pidFile)}, String(child.pid));
      setInterval(() => {}, 1000);
    `;

    const controller = new AbortController();
    const managed = spawnManaged(process.execPath, ['-e', parentScript], {
      signal: controller.signal,
    });

    try {
      const deadline = Date.now() + 5000;
      while (Date.now() < deadline) {
        try {
          const text = readFileSync(pidFile, 'utf8').trim();
          if (text) {
            grandchildPid = Number(text);
            break;
          }
        } catch {
          // Wait for parent script to write grandchild PID.
        }
        await new Promise((r) => setTimeout(r, 50));
      }

      expect(grandchildPid).toBeGreaterThan(0);
      expect(isPidAlive(grandchildPid)).toBe(true);

      controller.abort();
      const result = await managed.done;
      expect(result.aborted).toBe(true);

      const exited = await waitForExit(grandchildPid, 5000);
      expect(exited).toBe(true);
    } finally {
      if (grandchildPid > 0 && isPidAlive(grandchildPid)) {
        await killTree(grandchildPid);
      }
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('terminates a command when timeoutMs is exceeded', async () => {
    const managed = spawnManaged(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
      timeoutMs: 150,
    });
    const result = await managed.done;
    expect(result.timedOut).toBe(true);
  });
});
