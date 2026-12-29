/**
 * Seeds one `trusted` and one `untrusted` test project row into `athanga.db` so you can
 * try Settings → Scopes (WP-15) before full Projects CRUD arrives in WP-28 (M22).
 *
 * Usage (PowerShell):
 *   node packages/core/scripts/seed-demo-project.mjs "$env:APPDATA\@athanga\desktop\athanga.db"
 *   # Optionally pass a project folder as the 2nd argument (defaults to current folder).
 */
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const dbArg = process.argv[2];
if (!dbArg) {
  console.error(
    'Usage: node packages/core/scripts/seed-demo-project.mjs <path-to-athanga.db> [project-folder]',
  );
  process.exit(1);
}

const dbPath = resolve(dbArg);
if (!existsSync(dbPath)) {
  console.error(`Database file not found: ${dbPath}`);
  console.error('Launch Athanga once first so it creates athanga.db.');
  process.exit(1);
}

const projectPath = resolve(process.argv[3] ?? process.cwd());
const now = new Date().toISOString();
const db = new DatabaseSync(dbPath);
try {
  const stmt = db.prepare(`
    INSERT INTO projects (id, name, path, trust, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      name = excluded.name,
      path = excluded.path,
      trust = excluded.trust,
      updated_at = excluded.updated_at
  `);
  stmt.run('demo-trusted', 'Demo Trusted Project', projectPath, 'trusted', now, now);
  stmt.run('demo-untrusted', 'Demo Untrusted Project', projectPath, 'untrusted', now, now);
  console.log('Seeded 2 demo projects into', dbPath);
  console.log(' - demo-trusted   (trusted)  :', projectPath);
  console.log(' - demo-untrusted (untrusted):', projectPath);
} finally {
  db.close();
}
