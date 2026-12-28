import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startFakeProvider, type FakeProviderServer } from '@athanga/fake-provider';
import {
  ModelCatalog,
  ModelGateway,
  type ModelCatalogEntry,
  type ProviderConfig,
} from '@athanga/gateway';
import { newId, nowIso } from '@athanga/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { ContextEngine } from '../src/context/engine.js';
import { isSecretFileName, loadProjectInstructionsAndMemory } from '../src/context/instructions.js';
import { ThreadConversationSource } from '../src/context/thread-source.js';
import type {
  ContextMessage,
  ConversationSource,
  ProjectContextInfo,
  SaveSummaryInput,
} from '../src/context/types.js';
import { openDatabase } from '../src/db/database.js';
import { runMigrations } from '../src/db/migrations.js';
import {
  MessagesRepo,
  ProjectsLookupRepo,
  SummariesRepo,
  ThreadsRepo,
  type SummaryRecord,
} from '../src/db/repositories.js';

const tempDirs: string[] = [];
const servers: FakeProviderServer[] = [];

function makeTempDir(prefix = 'athanga-ctx-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (servers.length > 0) {
    await servers.pop()?.close();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

/** In-memory stand-in for `{ run }` until SQLite `RunConversationSource` lands in WP-17. */
class MemoryRunSource implements ConversationSource {
  readonly kind = 'run' as const;
  readonly id: string;
  private readonly project: ProjectContextInfo | null;
  private readonly messages: ContextMessage[] = [];
  private summary: SummaryRecord | null = null;

  constructor(id: string, project: ProjectContextInfo | null = null) {
    this.id = id;
    this.project = project;
  }

  addMessage(role: ContextMessage['role'], text: string, id = newId()): ContextMessage {
    const msg: ContextMessage = {
      id,
      role,
      parts: [{ type: 'text', text }],
      createdAt: nowIso(),
    };
    this.messages.push(msg);
    return msg;
  }

  editMessage(id: string, newText: string): void {
    const found = this.messages.find((m) => m.id === id);
    if (found) {
      found.parts = [{ type: 'text', text: newText }];
    }
  }

  deleteMessage(id: string): void {
    const idx = this.messages.findIndex((m) => m.id === id);
    if (idx >= 0) {
      this.messages.splice(idx, 1);
    }
  }

  getProjectContext(): ProjectContextInfo | null {
    return this.project;
  }

  listMessages(): ContextMessage[] {
    return this.messages.map((m) => ({ ...m, parts: m.parts.map((p) => ({ ...p })) }));
  }

  loadSummary(): SummaryRecord | null {
    return this.summary;
  }

  saveSummary(input: SaveSummaryInput): SummaryRecord {
    const now = nowIso();
    this.summary = {
      id: newId(),
      threadId: this.id,
      text: input.text,
      coveredCount: input.coveredCount,
      upToMessageId: input.upToMessageId,
      coveredHash: input.coveredHash,
      tokenEstimate: input.tokenEstimate,
      createdAt: this.summary?.createdAt ?? now,
      updatedAt: now,
    };
    return this.summary;
  }

  deleteSummary(): void {
    this.summary = null;
  }
}

function makeModel(provider: string, model: string, contextTokens: number): ModelCatalogEntry {
  return {
    provider,
    model,
    name: `${provider}/${model}`,
    contextTokens,
    maxOutputTokens: 1024,
    tools: true,
    parallelTools: false,
    vision: false,
    json: true,
    fim: false,
    quality: 'good',
    speed: 'fast',
    tokenizer: 'cl100k',
    limits: {},
    purposes: ['chat'],
    source: 'user',
  };
}

function makeProvider(id: string, baseUrl: string): ProviderConfig {
  return {
    id,
    name: id,
    dialect: 'openai-chat',
    baseUrl,
    authStrategy: 'bearer',
    capabilities: {},
    source: 'user',
  };
}

describe('WP-07 Context Engine (M6-A)', () => {
  it('blocks every required secret file name and escaping symlinks', () => {
    const blocked = [
      '.env',
      '.env.local',
      '.env.production',
      'server.pem',
      'private.key',
      'cert.pfx',
      'store.p12',
      'id_rsa',
      'id_rsa.pub',
      'id_ed25519',
      '.npmrc',
      '.netrc',
      '.git-credentials',
      'secrets.json',
      'secrets.md',
      '.aws/credentials',
      'nested/.aws/credentials',
    ];
    for (const file of blocked) {
      expect(isSecretFileName(file), `expected blocked: ${file}`).toBe(true);
    }
    expect(isSecretFileName('ATHANGA.md')).toBe(false);
    expect(isSecretFileName('CLAUDE.md')).toBe(false);
    expect(isSecretFileName('.athanga/memory/decisions.md')).toBe(false);

    const projectDir = makeTempDir('athanga-proj-');
    const outsideDir = makeTempDir('athanga-out-');
    const memDir = join(projectDir, '.athanga', 'memory');
    mkdirSync(memDir, { recursive: true });
    writeFileSync(join(projectDir, '.env'), 'SECRET_ENV_VALUE=super-secret');
    writeFileSync(join(projectDir, '.npmrc'), '//registry/:_authToken=npm-secret');
    writeFileSync(join(memDir, 'secrets.md'), 'MEMORY_SECRET_VALUE=nope');
    writeFileSync(join(memDir, 'notes.md'), 'Safe project note.');
    writeFileSync(join(projectDir, 'ATHANGA.md'), 'Always use TypeScript strict mode.');
    writeFileSync(join(projectDir, 'CLAUDE.md'), 'Prefer small focused edits.');
    writeFileSync(join(outsideDir, 'outside.md'), 'OUTSIDE_SECRET_DATA');

    let symlinkCreated = false;
    try {
      symlinkSync(join(outsideDir, 'outside.md'), join(memDir, 'escape.md'));
      symlinkCreated = true;
    } catch {
      // Windows without Developer Mode/admin may reject file symlinks; skip only the link creation.
    }

    const loaded = loadProjectInstructionsAndMemory(
      { projectId: 'p1', path: projectDir, trust: 'trusted' },
      { availableBudget: 20_000, charsPerToken: 4 },
    );

    expect(loaded.instructionsText).toContain('Always use TypeScript strict mode.');
    expect(loaded.instructionsText).toContain('Prefer small focused edits.');
    expect(loaded.memoryText).toContain('Safe project note.');
    expect(loaded.instructionsText + loaded.memoryText).not.toContain('SECRET_ENV_VALUE');
    expect(loaded.instructionsText + loaded.memoryText).not.toContain('npm-secret');
    expect(loaded.instructionsText + loaded.memoryText).not.toContain('MEMORY_SECRET_VALUE');
    expect(loaded.leftOut.some((l) => l.kind === 'secret_file_skipped')).toBe(true);
    if (symlinkCreated) {
      expect(loaded.memoryText).not.toContain('OUTSIDE_SECRET_DATA');
      expect(loaded.leftOut.some((l) => l.kind === 'symlink_escaped')).toBe(true);
    }
  });

  it('loads zero instruction/memory files for untrusted or project-less threads and enforces token caps', () => {
    const projectDir = makeTempDir('athanga-trust-');
    const memDir = join(projectDir, '.athanga', 'memory');
    mkdirSync(memDir, { recursive: true });
    writeFileSync(join(projectDir, 'ATHANGA.md'), 'A'.repeat(20_000));
    writeFileSync(join(memDir, 'long.md'), 'B'.repeat(12_000));

    const untrusted = loadProjectInstructionsAndMemory(
      { projectId: 'p1', path: projectDir, trust: 'untrusted' },
      { availableBudget: 16_000, charsPerToken: 4 },
    );
    expect(untrusted.instructionsText).toBe('');
    expect(untrusted.memoryText).toBe('');
    expect(untrusted.leftOut.some((l) => l.kind === 'instructions_untrusted')).toBe(true);

    const noProject = loadProjectInstructionsAndMemory(null, {
      availableBudget: 16_000,
      charsPerToken: 4,
    });
    expect(noProject.instructionsText).toBe('');
    expect(noProject.memoryText).toBe('');

    const trusted = loadProjectInstructionsAndMemory(
      { projectId: 'p1', path: projectDir, trust: 'trusted' },
      {
        availableBudget: 16_000,
        instructionsTokenCap: 500,
        memoryTokenCap: 300,
        charsPerToken: 4,
      },
    );
    expect(trusted.instructionsText).toContain('[...truncated]');
    expect(trusted.memoryText).toContain('[...truncated]');
    expect(trusted.leftOut.some((l) => l.kind === 'instructions_truncated')).toBe(true);
    expect(trusted.leftOut.some((l) => l.kind === 'memory_truncated')).toBe(true);
  });

  it('packs a 200-message synthetic chat into a small 4096-token model, keeps early decision, and preserves originals', async () => {
    const dir = makeTempDir('athanga-200-');
    const opened = openDatabase(dir);
    try {
      runMigrations(opened.db, opened.backupsDir);
      const threads = new ThreadsRepo(opened.db, opened.attachmentsDir);
      const messages = new MessagesRepo(opened.db);
      const summaries = new SummariesRepo(opened.db);
      const projects = new ProjectsLookupRepo(opened.db);

      const thread = threads.create({ title: '200 msg chat' });
      messages.appendUserMessage(thread.id, [
        { type: 'text', text: 'DECISION: Always store timestamps in UTC ISO-8601 format.' },
      ]);
      for (let i = 1; i < 200; i += 1) {
        const role = i % 2 === 0 ? 'user' : 'assistant';
        const text = `Message #${i}: ${'discussion details '.repeat(12)}`;
        if (role === 'user') {
          messages.appendUserMessage(thread.id, [{ type: 'text', text }]);
        } else {
          const m = messages.createStreamingAssistantMessage(thread.id, 'fake/m1');
          messages.finalizeMessage(m.id, 'done', [{ type: 'text', text }]);
        }
      }

      const source = new ThreadConversationSource({
        threadId: thread.id,
        threads,
        messages,
        summaries,
        projects,
      });

      const engine = new ContextEngine({
        summarizer: async (req) => {
          const hasDecision = req.messagesToSummarize.some((m) =>
            m.parts.some((p) => p.type === 'text' && p.text.includes('UTC ISO-8601')),
          );
          return hasDecision
            ? 'Decisions: Always store timestamps in UTC ISO-8601 format.'
            : (req.previousSummary ?? 'No key decisions.');
        },
      });

      const built = await engine.build(source, {
        contextSize: 4096,
        replyReserve: 512,
        systemPrompt: 'You are Athanga.',
        keepRecentMessages: 6,
      });

      expect(built.tokenEstimate).toBeLessThanOrEqual(built.availableBudget);
      expect(built.usedSummary).toBe(true);
      expect(built.system).toContain('UTC ISO-8601');
      expect(built.messages.length).toBeLessThanOrEqual(6);
      expect(messages.listByThread(thread.id)).toHaveLength(200); // originals untouched!
      expect(summaries.getByThread(thread.id)?.coveredCount).toBe(194);
    } finally {
      opened.close();
    }
  });

  it('performs rolling summaries and keeps recent tail verbatim', async () => {
    const run = new MemoryRunSource('run-roll');
    for (let i = 1; i <= 10; i += 1) {
      run.addMessage(
        i % 2 === 1 ? 'user' : 'assistant',
        `Turn ${i}: ${'alpha '.repeat(40)}`,
        `m${i}`,
      );
    }

    const calls: Array<{ prev: string | null; count: number }> = [];
    const engine = new ContextEngine({
      summarizer: async (req) => {
        calls.push({ prev: req.previousSummary, count: req.messagesToSummarize.length });
        const tags = req.messagesToSummarize
          .map((m) => (m.parts[0]?.type === 'text' ? m.parts[0].text.slice(0, 7) : ''))
          .join(', ');
        return req.previousSummary ? `${req.previousSummary} | ${tags}` : `Summary: ${tags}`;
      },
    });

    const first = await engine.build(run, {
      contextSize: 1000,
      replyReserve: 200,
      keepRecentMessages: 4,
    });
    expect(first.usedSummary).toBe(true);
    expect(calls[0]).toEqual({ prev: null, count: 6 }); // m1..m6 summarized, m7..m10 verbatim
    expect(first.messages).toHaveLength(4);

    // Append 3 more messages -> triggers rolling merge (prev summary + m7..m9).
    run.addMessage('user', `Turn 11: ${'beta '.repeat(40)}`, 'm11');
    run.addMessage('assistant', `Turn 12: ${'beta '.repeat(40)}`, 'm12');
    run.addMessage('user', `Turn 13: ${'beta '.repeat(40)}`, 'm13');

    const second = await engine.build(run, {
      contextSize: 700,
      replyReserve: 100,
      keepRecentMessages: 4,
    });
    expect(calls[1]?.prev).toContain('Summary:');
    expect(calls[1]?.count).toBe(3); // only m7..m9 folded into prior summary
    expect(second.system).toContain('Turn 1:');
    expect(second.system).toContain('Turn 7:');
    expect(second.messages).toHaveLength(4);
    expect(second.messages[3]?.parts[0]).toMatchObject({
      type: 'text',
      text: expect.stringContaining('Turn 13:'),
    });
  });

  it('discards stale summary when a message inside its covered range is edited or deleted', async () => {
    const run = new MemoryRunSource('run-inv');
    for (let i = 1; i <= 10; i += 1) {
      run.addMessage('user', `Msg ${i}: ${'word '.repeat(35)}`, `id-${i}`);
    }

    const engine = new ContextEngine({
      summarizer: async () => 'Cached summary text',
    });

    await engine.build(run, { contextSize: 900, replyReserve: 200, keepRecentMessages: 4 });
    expect(run.loadSummary()?.coveredCount).toBe(6);

    // Case 1: Edit message inside covered range.
    run.editMessage('id-2', 'Edited content inside summarized range');
    const afterEdit = await engine.build(run, {
      contextSize: 50_000, // high window so it does NOT re-summarize immediately
      replyReserve: 1000,
      keepRecentMessages: 4,
    });
    expect(afterEdit.leftOut.some((l) => l.kind === 'summary_invalidated')).toBe(true);
    expect(run.loadSummary()).toBeNull();

    // Rebuild summary, then Case 2: Delete message inside covered range.
    await engine.build(run, { contextSize: 900, replyReserve: 200, keepRecentMessages: 4 });
    expect(run.loadSummary()).not.toBeNull();

    run.deleteMessage('id-3');
    const afterDelete = await engine.build(run, {
      contextSize: 50_000,
      replyReserve: 1000,
      keepRecentMessages: 4,
    });
    expect(afterDelete.leftOut.some((l) => l.kind === 'summary_invalidated')).toBe(true);
    expect(run.loadSummary()).toBeNull();
  });

  it('rebuilds request when ModelGateway switches to a smaller model (fake-provider)', async () => {
    const pLarge = await startFakeProvider({ kind: 'rate_limit_429', retryAfterSeconds: 0 });
    const pSmall = await startFakeProvider({ kind: 'ok', chunks: ['small ok'] });
    servers.push(pLarge, pSmall);

    const run = new MemoryRunSource('run-switch');
    for (let i = 1; i <= 40; i += 1) {
      run.addMessage(i % 2 === 1 ? 'user' : 'assistant', `Msg ${i}: ${'detail '.repeat(25)}`);
    }

    const engine = new ContextEngine();
    const providers = new Map([
      ['large', makeProvider('large', `${pLarge.url}/v1`)],
      ['small', makeProvider('small', `${pSmall.url}/v1`)],
    ]);

    const gw = new ModelGateway(
      {
        allowLoopbackForTests: true,
        retries: 0,
        waitFn: async () => {},
        listKeys: () => [
          {
            id: 'kL',
            providerId: 'large',
            label: 'L',
            last4: '1111',
            purposes: ['chat'],
            enabled: true,
            sortOrder: 0,
          },
          {
            id: 'kS',
            providerId: 'small',
            label: 'S',
            last4: '2222',
            purposes: ['chat'],
            enabled: true,
            sortOrder: 1,
          },
        ],
        getSecret: async () => 'fake',
        getProvider: (id) => providers.get(id),
        listProviders: () => Array.from(providers.values()),
        recordUsage: () => {},
        priorityModels: { fast: 'large/m-32k' },
      },
      new ModelCatalog([makeModel('large', 'm-32k', 32_000), makeModel('small', 'm-2k', 2_000)]),
    );

    const seenSizes: Array<{ model: string; count: number; est: number }> = [];
    const events: string[] = [];
    for await (const ev of gw.chat({
      task: 'fast',
      build: async (model) => {
        const built = await engine.build(run, {
          contextSize: model.contextTokens,
          replyReserve: 400,
          keepRecentMessages: 4,
        });
        seenSizes.push({
          model: model.model,
          count: built.messages.length,
          est: built.tokenEstimate,
        });
        return {
          model: model.model,
          system: built.system,
          messages: built.messages,
        };
      },
    })) {
      events.push(ev.type === 'text' ? `text:${ev.delta}` : ev.type);
    }

    expect(seenSizes).toHaveLength(2);
    expect(seenSizes[0]?.model).toBe('m-32k');
    expect(seenSizes[1]?.model).toBe('m-2k');
    expect(seenSizes[1]?.count ?? 999).toBeLessThan(seenSizes[0]?.count ?? 0);
    expect(seenSizes[1]?.est ?? 9999).toBeLessThanOrEqual(1600);
    expect(events).toContain('text:small ok');
  });

  it('throws CONTEXT_TOO_LARGE when latest message exceeds window, trims long tool results, falls back on summarizer error, and calibrates tokens', async () => {
    // 1. CONTEXT_TOO_LARGE on oversized latest message.
    const bigRun = new MemoryRunSource('run-big');
    bigRun.addMessage('user', 'X'.repeat(20_000));
    const engine = new ContextEngine();
    await expect(
      engine.build(bigRun, { contextSize: 2048, replyReserve: 512 }),
    ).rejects.toMatchObject({
      code: 'CONTEXT_TOO_LARGE',
    });

    // 2. Oversized tool result trimmed keeping head + tail, summarizer error handled gracefully.
    const toolRun = new MemoryRunSource('run-tool');
    const longOutput = `HEAD_MARKER_${'z'.repeat(2000)}_TAIL_MARKER`;
    toolRun.addMessage('user', 'run tool');
    toolRun['messages'].push({
      id: 't1',
      role: 'tool',
      parts: [{ type: 'toolResult', id: 'call_1', content: longOutput }],
      createdAt: nowIso(),
    });
    toolRun.addMessage('user', 'latest question');

    const failEngine = new ContextEngine({
      summarizer: async () => {
        throw new Error('quota exhausted');
      },
    });
    const built = await failEngine.build(toolRun, {
      contextSize: 900,
      replyReserve: 400,
      keepRecentMessages: 1,
    });
    expect(built.tokenEstimate).toBeLessThanOrEqual(built.availableBudget);
    expect(built.leftOut.some((l) => l.kind === 'summary_failed_dropped_oldest')).toBe(true);
    const toolMsg = built.messages.find((m) => m.role === 'tool');
    if (toolMsg && toolMsg.parts[0]?.type === 'toolResult') {
      expect(toolMsg.parts[0].content).toContain('HEAD_MARKER_');
      expect(toolMsg.parts[0].content).toContain('_TAIL_MARKER');
      expect(toolMsg.parts[0].content).toContain('middle trimmed');
    }

    // 3. Token calibration updates charsPerToken from reported usage (F-28).
    const before = engine.getCharsPerToken();
    engine.calibrateFromReportedUsage(3000, 1000); // observed 3.0 chars/token
    expect(engine.getCharsPerToken()).toBeLessThan(before);
  });
});
