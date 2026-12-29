import type { CanonicalMessage, CanonicalPart, CanonicalRole } from '@athanga/gateway';
import type { ToolDefinition } from '@athanga/shared';
import type { SummaryRecord } from '../db/repositories.js';

export interface ContextMessage {
  id: string;
  role: CanonicalRole;
  parts: CanonicalPart[];
  createdAt: string;
}

export interface ProjectContextInfo {
  projectId: string | null;
  path: string | null;
  trust: 'untrusted' | 'trusted';
}

export interface SaveSummaryInput {
  text: string;
  coveredCount: number;
  upToMessageId: string;
  coveredHash: string;
  tokenEstimate: number;
}

/**
 * Source adapter shared by chat threads and agent runs (F-14).
 * Real SQLite `RunConversationSource` arrives in WP-17; tests use an in-memory stand-in.
 */
export interface ConversationSource {
  readonly kind: 'thread' | 'run';
  readonly id: string;
  getProjectContext(): ProjectContextInfo | null;
  listMessages(): ContextMessage[];
  loadSummary(): SummaryRecord | null;
  saveSummary(input: SaveSummaryInput): SummaryRecord;
  deleteSummary(): void;
}

export type LeftOutReason =
  | 'instructions_untrusted'
  | 'instructions_truncated'
  | 'memory_truncated'
  | 'secret_file_skipped'
  | 'symlink_escaped'
  | 'tool_result_trimmed'
  | 'messages_summarized'
  | 'summary_invalidated'
  | 'summary_truncated'
  | 'summary_failed_dropped_oldest'
  | 'messages_dropped'
  | 'related_file_dropped';

export interface LeftOutEntry {
  kind: LeftOutReason;
  detail: string;
  tokensSaved?: number | undefined;
}

export interface RelatedFileSlot {
  path: string;
  content: string;
}

export interface ContextBuildOptions {
  contextSize: number;
  replyReserve: number;
  systemPrompt?: string | undefined;
  tools?: ToolDefinition[] | undefined;
  /** Fraction of safety headroom added to token estimates (default 0.12 = 12%). */
  safetyMargin?: number | undefined;
  /** Threshold of available budget that triggers rolling summarization (default 0.70 = 70%). */
  summarizeThreshold?: number | undefined;
  /** Number of most-recent messages kept verbatim and never summarized (default 6). */
  keepRecentMessages?: number | undefined;
  /** Maximum tokens allowed for combined ATHANGA.md + CLAUDE.md (default 2000). */
  instructionsTokenCap?: number | undefined;
  /** Maximum tokens allowed for combined .athanga/memory/ notes (default 1000). */
  memoryTokenCap?: number | undefined;
  /** Reserved slot for related project files (populated by M6-B in WP-22). */
  relatedFiles?: RelatedFileSlot[] | undefined;
  signal?: AbortSignal | undefined;
}

export interface BuiltContext {
  system: string;
  messages: CanonicalMessage[];
  tools: ToolDefinition[];
  tokenEstimate: number;
  availableBudget: number;
  usedSummary: boolean;
  leftOut: LeftOutEntry[];
  notices: string[];
}

export interface SummarizeRequest {
  previousSummary: string | null;
  messagesToSummarize: ContextMessage[];
  maxTokens: number;
  signal?: AbortSignal | undefined;
}

/** Injected summarizer callback so M6 never imports M5's router directly. */
export type SummarizerFn = (req: SummarizeRequest) => Promise<string>;

/** Injected active-plugin skill catalog provider (F-31: M10 registers skills with M6). */
export type SkillCatalogProvider = (ctx: {
  projectId: string | null;
  mode?: 'chat' | 'ide' | 'agent' | undefined;
}) => string;
