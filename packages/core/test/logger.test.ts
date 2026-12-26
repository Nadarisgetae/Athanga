import { mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Redactor } from '@athanga/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { RotatingJsonLogger } from '../src/logger.js';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'athanga-log-'));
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

describe('RotatingJsonLogger', () => {
  it('scrubs secrets and flushes buffered info records on close', async () => {
    const dir = makeTempDir();
    const redactor = new Redactor();
    const secret = 'super-secret-log-value-12345';
    redactor.registerSecret(secret);

    const logger = new RotatingJsonLogger({
      logsDir: dir,
      redactor,
      flushIntervalMs: 60_000,
    });

    logger.info(`Using ${secret}`, { nested: secret });
    expect(readdirSync(dir)).toHaveLength(0);

    await logger.close();
    const content = readFileSync(join(dir, 'core.jsonl'), 'utf8');
    expect(content).not.toContain(secret);
    expect(content).toContain('[REDACTED]');
    expect(JSON.parse(content.trim())).toMatchObject({ level: 'info' });
  });

  it('writes error records immediately without waiting for flush interval', async () => {
    const dir = makeTempDir();
    const logger = new RotatingJsonLogger({
      logsDir: dir,
      redactor: new Redactor(),
      flushIntervalMs: 60_000,
    });

    logger.info('buffered line before error');
    logger.error('boom');

    // Allow the async write chain to settle without calling flush().
    await new Promise((r) => setTimeout(r, 50));
    const content = readFileSync(join(dir, 'core.jsonl'), 'utf8');
    expect(content).toContain('buffered line before error');
    expect(content).toContain('"level":"error"');
    expect(content).toContain('boom');
    await logger.close();
  });

  it('rotates on size limit and prunes old files on Windows', async () => {
    const dir = makeTempDir();
    const staleFile = join(dir, 'core.jsonl.2020-01-01T00-00-00-000Z-1');
    writeFileSync(staleFile, 'old\n', 'utf8');
    const oldDate = new Date(Date.now() - 10 * 24 * 60 * 60 * 1000);
    utimesSync(staleFile, oldDate, oldDate);

    const logger = new RotatingJsonLogger({
      logsDir: dir,
      redactor: new Redactor(),
      maxFileBytes: 180,
      maxTotalBytes: 400,
      maxAgeMs: 7 * 24 * 60 * 60 * 1000,
      flushIntervalMs: 10,
    });

    for (let i = 0; i < 6; i += 1) {
      logger.info(`entry-${i}-${'x'.repeat(80)}`);
      await logger.flush();
    }
    await logger.close();

    const files = readdirSync(dir);
    expect(files).toContain('core.jsonl');
    expect(files).not.toContain('core.jsonl.2020-01-01T00-00-00-000Z-1');
    expect(files.some((f) => f.startsWith('core.jsonl.'))).toBe(true);
  });
});
