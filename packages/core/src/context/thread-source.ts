import type { CanonicalPart, CanonicalRole } from '@athanga/gateway';
import type {
  MessagePart,
  MessagesRepo,
  ProjectsLookupRepo,
  SummariesRepo,
  SummaryRecord,
  ThreadsRepo,
} from '../db/repositories.js';
import type {
  ContextMessage,
  ConversationSource,
  ProjectContextInfo,
  SaveSummaryInput,
} from './types.js';

function mapPartsToCanonical(parts: MessagePart[]): CanonicalPart[] {
  return parts.map((part): CanonicalPart => {
    switch (part.type) {
      case 'text':
        return { type: 'text', text: part.text };
      case 'image':
        return { type: 'image', dataUrl: part.path, mimeType: part.mimeType };
      case 'toolCall':
        return { type: 'toolCall', id: part.id, name: part.name, input: part.input };
      case 'toolResult':
        return {
          type: 'toolResult',
          id: part.id,
          content: part.content,
        };
    }
  });
}

function mapRole(role: 'system' | 'user' | 'assistant' | 'tool'): CanonicalRole {
  return role === 'system' ? 'user' : role;
}

/**
 * SQLite-backed `ConversationSource` for chat threads (`{ thread: id }`).
 * Never modifies or deletes original rows in `messages`.
 */
export class ThreadConversationSource implements ConversationSource {
  readonly kind = 'thread' as const;
  readonly id: string;

  private readonly threads: ThreadsRepo;
  private readonly messages: MessagesRepo;
  private readonly summaries: SummariesRepo;
  private readonly projects: ProjectsLookupRepo;

  constructor(deps: {
    threadId: string;
    threads: ThreadsRepo;
    messages: MessagesRepo;
    summaries: SummariesRepo;
    projects: ProjectsLookupRepo;
  }) {
    this.id = deps.threadId;
    this.threads = deps.threads;
    this.messages = deps.messages;
    this.summaries = deps.summaries;
    this.projects = deps.projects;
  }

  getProjectContext(): ProjectContextInfo | null {
    const thread = this.threads.getById(this.id);
    if (!thread || !thread.projectId) {
      return null;
    }
    const project = this.projects.getById(thread.projectId);
    if (!project) {
      return null;
    }
    return {
      projectId: project.id,
      path: project.path,
      trust: project.trust,
    };
  }

  listMessages(): ContextMessage[] {
    return this.messages.listByThread(this.id).map((m) => ({
      id: m.id,
      role: mapRole(m.role),
      parts: mapPartsToCanonical(m.parts),
      createdAt: m.createdAt,
    }));
  }

  loadSummary(): SummaryRecord | null {
    return this.summaries.getByThread(this.id);
  }

  saveSummary(input: SaveSummaryInput): SummaryRecord {
    return this.summaries.upsert({
      threadId: this.id,
      text: input.text,
      coveredCount: input.coveredCount,
      upToMessageId: input.upToMessageId,
      coveredHash: input.coveredHash,
      tokenEstimate: input.tokenEstimate,
    });
  }

  deleteSummary(): void {
    this.summaries.deleteByThread(this.id);
  }
}
