import type {
  ContextMessage,
  ConversationSource,
  ProjectContextInfo,
  SaveSummaryInput,
} from '../context/types.js';
import type { ProjectsLookupRepo, SummaryRecord } from '../db/repositories.js';
import type { RunEventsRepo, RunsRepo } from './repositories.js';

/**
 * SQLite-backed `ConversationSource` for agent runs (`kind: 'run'`, `F-14`, WP-17).
 *
 * Run summaries decision (Condition #9): trimming only — NO schema change to `summaries`
 * table (`summaries.thread_id` references `threads(id)`). Exact conversation history is
 * rebuilt cleanly from persisted `run_events` on every step and on resume after crashes.
 */
export class RunConversationSource implements ConversationSource {
  readonly kind = 'run' as const;
  readonly id: string;

  constructor(
    runId: string,
    private readonly runs: RunsRepo,
    private readonly runEvents: RunEventsRepo,
    private readonly projects: ProjectsLookupRepo,
  ) {
    this.id = runId;
  }

  getProjectContext(): ProjectContextInfo | null {
    const run = this.runs.getById(this.id);
    if (!run) return null;
    const project = this.projects.getById(run.projectId);
    if (!project) return null;
    return {
      projectId: project.id,
      path: run.envRoot,
      trust: project.trust,
    };
  }

  listMessages(): ContextMessage[] {
    const run = this.runs.getById(this.id);
    if (!run) return [];
    const messages: ContextMessage[] = [
      {
        id: `${this.id}:task`,
        role: 'user',
        parts: [{ type: 'text', text: run.taskText }],
        createdAt: run.createdAt,
      },
    ];

    for (const ev of this.runEvents.replayAfter(this.id, 0)) {
      const p = ev.payload;
      if (ev.type === 'message') {
        const role = p['role'] === 'assistant' ? 'assistant' : 'user';
        const text = typeof p['text'] === 'string' ? p['text'] : '';
        if (text.length > 0) {
          messages.push({
            id: ev.id,
            role,
            parts: [{ type: 'text', text }],
            createdAt: ev.createdAt,
          });
        }
      } else if (ev.type === 'toolCall') {
        const callId = typeof p['callId'] === 'string' ? p['callId'] : ev.id;
        const name = typeof p['name'] === 'string' ? p['name'] : 'unknown';
        const input = (p['input'] && typeof p['input'] === 'object' ? p['input'] : {}) as Record<
          string,
          unknown
        >;
        messages.push({
          id: ev.id,
          role: 'assistant',
          parts: [{ type: 'toolCall', id: callId, name, input }],
          createdAt: ev.createdAt,
        });
      } else if (ev.type === 'toolResult') {
        const callId = typeof p['callId'] === 'string' ? p['callId'] : ev.id;
        const content = typeof p['content'] === 'string' ? p['content'] : '';
        messages.push({
          id: ev.id,
          role: 'tool',
          parts: [{ type: 'toolResult', id: callId, content }],
          createdAt: ev.createdAt,
        });
      }
    }

    return messages;
  }

  loadSummary(): SummaryRecord | null {
    return null;
  }

  saveSummary(_input: SaveSummaryInput): SummaryRecord {
    throw new Error('Run summaries use trimming only in WP-17 (no DB summaries table change).');
  }

  deleteSummary(): void {
    // No-op: trimming only in WP-17.
  }
}
