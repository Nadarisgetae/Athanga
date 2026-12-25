import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';

const require = createRequire(import.meta.url);
const electronPath = require('electron');
const appDir = resolve(import.meta.dirname, '..');

const env = {
  ...process.env,
  ATHANGA_SMOKE: '1',
};
// Avoid inheriting ELECTRON_RUN_AS_NODE from Electron-based terminals/IDEs.
delete env.ELECTRON_RUN_AS_NODE;

const child = spawn(electronPath, [appDir], {
  env,
  stdio: ['ignore', 'pipe', 'pipe'],
});

let stdout = '';
let stderr = '';
child.stdout.setEncoding('utf8');
child.stdout.on('data', (chunk) => {
  stdout += chunk;
});
child.stderr.setEncoding('utf8');
child.stderr.on('data', (chunk) => {
  stderr += chunk;
});

const timeout = setTimeout(() => {
  child.kill();
  console.error('Smoke test timed out');
  process.exit(1);
}, 30_000);

child.once('close', (code) => {
  clearTimeout(timeout);
  const lines = stdout
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  const resultLine = [...lines].reverse().find((l) => l.startsWith('{"ok":'));
  if (!resultLine) {
    console.error('Smoke test produced no result JSON.');
    if (stdout) console.error('STDOUT:', stdout);
    if (stderr) console.error('STDERR:', stderr);
    process.exit(code || 1);
  }
  const result = JSON.parse(resultLine);
  if (!result.ok || code !== 0) {
    console.error('Smoke test FAILED:', result);
    if (stderr) console.error('STDERR:', stderr);
    process.exit(1);
  }
  console.log('Smoke test PASSED:', resultLine);
});
