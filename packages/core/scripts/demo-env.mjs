import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DirectEnvironment, GitService } from '../dist/index.js';

const tempDir = mkdtempSync(join(tmpdir(), 'athanga env demo-'));
const git = new GitService();
const env = new DirectEnvironment(tempDir, git);

try {
  console.log('=== WP-10 M13-A Direct Environment Demo ===');
  console.log('Root:', env.root);
  console.log('Git :', await git.check(true));

  await git.init(env.root);
  const w = env.files.write('notes/sample.txt', 'Hello from DirectEnvironment!\n');
  console.log('Wrote:', w);
  console.log('Read :', env.files.read('notes/sample.txt').content.trim());
  console.log(
    'Files:',
    env.files.list('.', { maxDepth: 3 }).map((e) => e.path),
  );
  console.log('Git status:', await git.status(env.root));

  try {
    env.files.read('../outside-secret.txt');
  } catch (err) {
    console.log(
      'Outside-project check REFUSED as expected:',
      err?.code ?? 'ERROR',
      '-',
      err?.message,
    );
  }
} finally {
  await env.dispose();
  rmSync(tempDir, { recursive: true, force: true });
}
