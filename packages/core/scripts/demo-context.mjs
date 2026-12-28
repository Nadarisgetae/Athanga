import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { estimateTokens } from '@athanga/shared';
import {
  ContextEngine,
  MessagesRepo,
  ProjectsLookupRepo,
  SummariesRepo,
  ThreadConversationSource,
  ThreadsRepo,
  openDatabase,
  runMigrations,
} from '../dist/index.js';

const tempDir = mkdtempSync(join(tmpdir(), 'athanga-ctx-demo-'));
const projectDir = join(tempDir, 'sample-project');
mkdirSync(join(projectDir, '.athanga', 'memory'), { recursive: true });
writeFileSync(join(projectDir, 'ATHANGA.md'), 'Project rule: keep changes small and tested.\n');
writeFileSync(join(projectDir, '.env'), 'API_KEY=should-never-appear-in-context\n');
writeFileSync(join(projectDir, '.npmrc'), '//registry/:_authToken=never-show-this\n');
writeFileSync(join(projectDir, '.athanga', 'memory', 'note.md'), 'Use plain B&W UI in v1.\n');

const opened = openDatabase(tempDir);
try {
  runMigrations(opened.db, opened.backupsDir);
  opened.db
    .prepare(
      `INSERT INTO projects (id, name, path, trust, created_at, updated_at)
       VALUES ('proj-1', 'Sample', ?, 'trusted', datetime('now'), datetime('now'))`,
    )
    .run(projectDir);

  const threads = new ThreadsRepo(opened.db, opened.attachmentsDir);
  const messages = new MessagesRepo(opened.db);
  const summaries = new SummariesRepo(opened.db);
  const projects = new ProjectsLookupRepo(opened.db);

  const thread = threads.create({ title: 'Demo 200-message chat', projectId: 'proj-1' });
  messages.appendUserMessage(thread.id, [
    { type: 'text', text: 'DECISION: Keep SQLite WAL mode on and never store secrets in DB.' },
  ]);
  for (let i = 1; i < 200; i += 1) {
    const text = `Turn #${i}: ${'Detailed engineering discussion about modules and tests. '.repeat(4)}`;
    if (i % 2 === 0) {
      messages.appendUserMessage(thread.id, [{ type: 'text', text }]);
    } else {
      const a = messages.createStreamingAssistantMessage(thread.id, 'demo/m1');
      messages.finalizeMessage(a.id, 'done', [{ type: 'text', text }]);
    }
  }

  const all = messages.listByThread(thread.id);
  const rawTokens = all.reduce(
    (sum, m) =>
      sum + m.parts.reduce((s, p) => s + (p.type === 'text' ? estimateTokens(p.text) : 0), 4),
    0,
  );

  const source = new ThreadConversationSource({
    threadId: thread.id,
    threads,
    messages,
    summaries,
    projects,
  });

  const engine = new ContextEngine({
    summarizer: async (req) => {
      const found = req.messagesToSummarize.some((m) =>
        m.parts.some((p) => p.type === 'text' && p.text.includes('SQLite WAL mode')),
      );
      return found
        ? 'Decisions: Keep SQLite WAL mode on and never store secrets in DB.'
        : (req.previousSummary ?? 'No decisions.');
    },
  });

  const large = await engine.build(source, {
    contextSize: 32_000,
    replyReserve: 2_000,
    systemPrompt: 'You are Athanga.',
    keepRecentMessages: 6,
  });
  const small = await engine.build(source, {
    contextSize: 4_096,
    replyReserve: 512,
    systemPrompt: 'You are Athanga.',
    keepRecentMessages: 6,
  });

  console.log('=== WP-07 Context Engine Demo (200 synthetic messages) ===');
  console.log(`Raw saved messages in DB : ${all.length} (~${rawTokens} tokens)`);
  console.log(
    `Large model (32k/30k av) : ${small.messages.length > 0 ? large.messages.length : 0} msgs sent, ~${large.tokenEstimate} tokens (summary=${large.usedSummary})`,
  );
  console.log(
    `Small model (4k/3584 av) : ${small.messages.length} msgs sent, ~${small.tokenEstimate} tokens (summary=${small.usedSummary})`,
  );
  console.log(`Originals still in DB    : ${messages.listByThread(thread.id).length}`);
  console.log(
    `Early decision preserved : ${small.system.includes('SQLite WAL mode') ? 'YES' : 'NO'}`,
  );
  console.log(
    `Secret files excluded    : ${!small.system.includes('should-never-appear') && !small.system.includes('never-show-this') ? 'YES' : 'NO'}`,
  );
  console.log(
    'Left-out notices         :',
    small.leftOut.map((l) => `${l.kind}: ${l.detail}`),
  );
} finally {
  opened.close();
  rmSync(tempDir, { recursive: true, force: true });
}
