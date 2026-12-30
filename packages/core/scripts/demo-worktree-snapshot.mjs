/**
 * WP-16 interactive demo:
 * 1) Creates a temp git repo with an initial commit
 * 2) Creates an isolated worktree, edits a file, shows the diff, then discards it cleanly
 * 3) Takes a shadow-git snapshot, edits/adds/deletes files, previews rollback, and rolls back byte-exact
 *
 * Run:
 *   pnpm build
 *   node packages/core/scripts/demo-worktree-snapshot.mjs
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  GitService,
  SnapshotService,
  SnapshotsRepo,
  WorktreeManager,
  WorktreesRepo,
  openDatabase,
  runMigrations,
} from '../dist/index.js';

const root = mkdtempSync(join(tmpdir(), 'athanga-demo-wp16-'));
const dataDir = join(root, 'data');
const repoDir = join(root, 'repo');
const git = new GitService();
const opened = openDatabase(dataDir);

try {
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(repoDir, { recursive: true });
  runMigrations(opened.db, opened.backupsDir);
  await git.init(repoDir);
  await git.runWithEnv(repoDir, ['config', 'user.name', 'Demo'], {});
  await git.runWithEnv(repoDir, ['config', 'user.email', 'demo@athanga.local'], {});
  writeFileSync(join(repoDir, 'hello.txt'), 'original line\r\n');
  await git.add(repoDir, ['hello.txt']);
  await git.commit(repoDir, 'initial');

  // 1. Worktree create -> edit -> diff -> discard
  const wtMgr = new WorktreeManager(dataDir, git, new WorktreesRepo(opened.db));
  const wt = await wtMgr.create({ projectId: 'demo', projectRoot: repoDir, label: 'demo-wt' });
  wt.files.write('hello.txt', 'edited inside worktree\r\n');
  console.log('\n1) WORKTREE DIFF:\n' + (await wtMgr.diff(repoDir, wt.record.id)));
  console.log(
    'Main repo untouched:',
    JSON.stringify(readFileSync(join(repoDir, 'hello.txt'), 'utf8')),
  );
  await wtMgr.discard(repoDir, wt.record.id);
  console.log('After discard — folder exists?', existsSync(wt.root));

  // 2. Snapshot -> mutate -> previewRollback -> rollback
  const snapSvc = new SnapshotService(dataDir, git, new SnapshotsRepo(opened.db));
  const snap = await snapSvc.create({ projectId: 'demo', envRoot: repoDir, label: 'before edits' });
  writeFileSync(join(repoDir, 'hello.txt'), 'mutated\n');
  writeFileSync(join(repoDir, 'extra.txt'), 'temporary file');
  const preview = await snapSvc.previewRollback(snap.snapshot.id);
  console.log('\n2) ROLLBACK PREVIEW:', {
    willOverwrite: preview.willOverwrite,
    willDelete: preview.willDelete,
    willRestore: preview.willRestore,
    diskUseBytes: preview.diskUseBytes,
  });
  const rolled = await snapSvc.rollback(snap.snapshot.id);
  console.log(
    'After rollback — hello.txt:',
    JSON.stringify(readFileSync(join(repoDir, 'hello.txt'), 'utf8')),
  );
  console.log('After rollback — extra.txt exists?', existsSync(join(repoDir, 'extra.txt')));
  console.log('Pre-rollback undo snapshot saved:', rolled.preRollbackSnapshotId);
} finally {
  opened.close();
  rmSync(root, { recursive: true, force: true });
}
