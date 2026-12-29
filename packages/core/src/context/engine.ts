import { createHash } from 'node:crypto';
import type { CanonicalMessage, CanonicalPart } from '@athanga/gateway';
import { DEFAULT_CHARS_PER_TOKEN, estimateTokens, type ToolDefinition } from '@athanga/shared';
import { CoreError } from '../router.js';
import { loadProjectInstructionsAndMemory, truncateToTokenCap } from './instructions.js';
import type {
  BuiltContext,
  ContextBuildOptions,
  ContextMessage,
  ConversationSource,
  LeftOutEntry,
  RelatedFileSlot,
  SkillCatalogProvider,
  SummarizerFn,
} from './types.js';

export const DEFAULT_SAFETY_MARGIN = 0.12;
export const DEFAULT_SUMMARIZE_THRESHOLD = 0.7;
export const DEFAULT_KEEP_RECENT_MESSAGES = 6;

const MESSAGE_OVERHEAD_TOKENS = 4;
const IMAGE_ESTIMATE_TOKENS = 258;
const TOOL_TRIM_THRESHOLD_CHARS = 1200;
const TOOL_TRIM_HEAD_CHARS = 350;
const TOOL_TRIM_TAIL_CHARS = 250;
const MIN_CHARS_PER_TOKEN = 2.0;
const MAX_CHARS_PER_TOKEN = 6.0;
const SUMMARY_MAX_OUTPUT_TOKENS = 600;

/**
 * Deterministic SHA-256 fingerprint of a message prefix (`id`, `role`, `parts`).
 * Any edit or delete inside the covered range changes this hash and invalidates the summary.
 */
export function computeCoveredHash(messages: readonly ContextMessage[]): string {
  const hash = createHash('sha256');
  for (const m of messages) {
    hash.update(JSON.stringify({ id: m.id, role: m.role, parts: m.parts }));
    hash.update('\n');
  }
  return hash.digest('hex');
}

function estimatePartTokens(part: CanonicalPart, charsPerToken: number): number {
  switch (part.type) {
    case 'text':
      return estimateTokens(part.text, charsPerToken);
    case 'image':
      return IMAGE_ESTIMATE_TOKENS;
    case 'toolCall':
      return (
        estimateTokens(part.name, charsPerToken) +
        estimateTokens(part.rawArguments ?? JSON.stringify(part.input ?? {}), charsPerToken) +
        4
      );
    case 'toolResult':
      return estimateTokens(part.content, charsPerToken) + 4;
  }
}

function estimateMessageTokens(msg: CanonicalMessage, charsPerToken: number): number {
  let total = MESSAGE_OVERHEAD_TOKENS;
  for (const part of msg.parts) {
    total += estimatePartTokens(part, charsPerToken);
  }
  return total;
}

function estimateToolsTokens(tools: readonly ToolDefinition[], charsPerToken: number): number {
  if (tools.length === 0) {
    return 0;
  }
  return estimateTokens(
    JSON.stringify(
      tools.map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema })),
    ),
    charsPerToken,
  );
}

function trimToolResultText(text: string): { text: string; trimmed: boolean } {
  if (text.length <= TOOL_TRIM_THRESHOLD_CHARS) {
    return { text, trimmed: false };
  }
  const head = text.slice(0, TOOL_TRIM_HEAD_CHARS);
  const tail = text.slice(-TOOL_TRIM_TAIL_CHARS);
  return {
    text: `${head}\n[...middle trimmed (${text.length - TOOL_TRIM_HEAD_CHARS - TOOL_TRIM_TAIL_CHARS} chars)...]\n${tail}`,
    trimmed: true,
  };
}

function cloneMessage(msg: ContextMessage): CanonicalMessage {
  return {
    role: msg.role,
    parts: msg.parts.map((p) => ({ ...p })),
  };
}

function withMargin(rawTokens: number, safetyMargin: number): number {
  return Math.ceil(rawTokens * (1 + Math.max(0, safetyMargin)));
}

function buildSystemText(parts: {
  basePrompt: string;
  instructionsText: string;
  memoryText: string;
  skillCatalogText: string;
  summaryText: string;
  relatedFiles: readonly RelatedFileSlot[];
}): string {
  const sections: string[] = [];
  if (parts.basePrompt.trim().length > 0) {
    sections.push(parts.basePrompt.trim());
  }
  if (parts.instructionsText.trim().length > 0) {
    sections.push(parts.instructionsText.trim());
  }
  if (parts.memoryText.trim().length > 0) {
    sections.push(parts.memoryText.trim());
  }
  if (parts.skillCatalogText.trim().length > 0) {
    sections.push(parts.skillCatalogText.trim());
  }
  if (parts.summaryText.trim().length > 0) {
    sections.push(`## Summary of earlier conversation\n${parts.summaryText.trim()}`);
  }
  if (parts.relatedFiles.length > 0) {
    const filesBlock = parts.relatedFiles
      .map((f) => `### File: ${f.path}\n${f.content}`)
      .join('\n\n');
    sections.push(`## Related project files\n${filesBlock}`);
  }
  return sections.join('\n\n');
}

export interface ContextEngineOptions {
  readonly summarizer?: SummarizerFn | undefined;
  readonly skillCatalogProvider?: SkillCatalogProvider | undefined;
  readonly initialCharsPerToken?: number | undefined;
}

/**
 * Core Context Engine (`M6-A`, WP-07).
 * Packs instructions (trusted projects only), tools, latest message, recent messages,
 * rolling summaries, and related files strictly within the target model's context window.
 */
export class ContextEngine {
  private readonly summarizer: SummarizerFn | undefined;
  private skillCatalogProvider: SkillCatalogProvider | undefined;
  private charsPerToken: number;

  constructor(options: ContextEngineOptions = {}) {
    this.summarizer = options.summarizer;
    this.skillCatalogProvider = options.skillCatalogProvider;
    this.charsPerToken = options.initialCharsPerToken ?? DEFAULT_CHARS_PER_TOKEN;
  }

  /** Attaches or replaces the active-plugin skill catalog provider (F-31). */
  setSkillCatalogProvider(provider: SkillCatalogProvider | undefined): void {
    this.skillCatalogProvider = provider;
  }

  getCharsPerToken(): number {
    return this.charsPerToken;
  }

  /**
   * Calibrates the chars-per-token ratio using real provider-reported usage (F-28).
   */
  calibrateFromReportedUsage(rawChars: number, actualInputTokens: number): void {
    if (rawChars <= 0 || actualInputTokens <= 0) {
      return;
    }
    const observed = Math.min(
      MAX_CHARS_PER_TOKEN,
      Math.max(MIN_CHARS_PER_TOKEN, rawChars / actualInputTokens),
    );
    this.charsPerToken = Number((this.charsPerToken * 0.7 + observed * 0.3).toFixed(3));
  }

  /**
   * Builds a model-ready request payload strictly sized for `options.contextSize - options.replyReserve`.
   * Throws `CoreError('CONTEXT_TOO_LARGE', ...)` when required items + latest message cannot fit.
   */
  async build(source: ConversationSource, options: ContextBuildOptions): Promise<BuiltContext> {
    const safetyMargin = options.safetyMargin ?? DEFAULT_SAFETY_MARGIN;
    const summarizeThreshold = options.summarizeThreshold ?? DEFAULT_SUMMARIZE_THRESHOLD;
    const keepRecent = Math.max(
      1,
      Math.floor(options.keepRecentMessages ?? DEFAULT_KEEP_RECENT_MESSAGES),
    );
    const availableBudget = Math.max(0, Math.floor(options.contextSize - options.replyReserve));
    const basePrompt = options.systemPrompt ?? '';
    const tools = options.tools ? [...options.tools] : [];
    const leftOut: LeftOutEntry[] = [];
    const notices: string[] = [];

    // Priority 1: System prompt + trusted project instructions & memory (capped).
    const projectCtx = source.getProjectContext();
    const loaded = loadProjectInstructionsAndMemory(projectCtx, {
      availableBudget,
      instructionsTokenCap: options.instructionsTokenCap,
      memoryTokenCap: options.memoryTokenCap,
      charsPerToken: this.charsPerToken,
    });
    leftOut.push(...loaded.leftOut);

    const skillCatalogText = this.skillCatalogProvider
      ? this.skillCatalogProvider({
          projectId: projectCtx?.projectId ?? null,
          mode: 'chat',
        })
      : '';

    const allMessages = source.listMessages();
    const latestSourceMsg =
      allMessages.length > 0 ? allMessages[allMessages.length - 1] : undefined;
    const latestMsg = latestSourceMsg ? cloneMessage(latestSourceMsg) : undefined;

    const fixedSystem = buildSystemText({
      basePrompt,
      instructionsText: loaded.instructionsText,
      memoryText: loaded.memoryText,
      skillCatalogText,
      summaryText: '',
      relatedFiles: [],
    });
    const toolsTokens = estimateToolsTokens(tools, this.charsPerToken);
    const fixedRawTokens =
      estimateTokens(fixedSystem, this.charsPerToken) +
      toolsTokens +
      (latestMsg ? estimateMessageTokens(latestMsg, this.charsPerToken) : 0);
    const fixedWithMargin = withMargin(fixedRawTokens, safetyMargin);

    // Condition #8: Never silently drop the latest message; ask the router for a larger model.
    if (fixedWithMargin > availableBudget) {
      throw new CoreError(
        'CONTEXT_TOO_LARGE',
        `Latest message and required instructions need ~${fixedWithMargin} tokens, exceeding this model's available window (${availableBudget}).`,
      );
    }

    // Validate cached summary against the exact covered message prefix (Condition #2).
    let validSummary = source.loadSummary();
    if (validSummary) {
      const count = validSummary.coveredCount;
      const prefixOk =
        count > 0 &&
        count <= allMessages.length &&
        allMessages[count - 1]?.id === validSummary.upToMessageId &&
        computeCoveredHash(allMessages.slice(0, count)) === validSummary.coveredHash;

      if (!prefixOk) {
        source.deleteSummary();
        validSummary = null;
        leftOut.push({
          kind: 'summary_invalidated',
          detail: 'Stored summary discarded because earlier messages were edited or deleted.',
        });
        notices.push('Older summary discarded after chat edits.');
      }
    }

    let coveredCount = validSummary?.coveredCount ?? 0;
    let summaryText = validSummary?.text ?? '';
    let usedSummary = summaryText.length > 0;
    const relatedFiles = options.relatedFiles ? [...options.relatedFiles] : [];

    const computeRawTotal = (
      currentSummary: string,
      currentRecent: readonly CanonicalMessage[],
      currentRelated: readonly RelatedFileSlot[],
    ): number => {
      const sys = buildSystemText({
        basePrompt,
        instructionsText: loaded.instructionsText,
        memoryText: loaded.memoryText,
        skillCatalogText,
        summaryText: currentSummary,
        relatedFiles: currentRelated,
      });
      let sum = estimateTokens(sys, this.charsPerToken) + toolsTokens;
      for (const m of currentRecent) {
        sum += estimateMessageTokens(m, this.charsPerToken);
      }
      if (latestMsg) {
        sum += estimateMessageTokens(latestMsg, this.charsPerToken);
      }
      return sum;
    };

    const currentUnsummarizedHistory = allMessages
      .slice(coveredCount, Math.max(coveredCount, allMessages.length - 1))
      .map(cloneMessage);

    // Condition #3 & #4: Rolling summary at 70% of the target model's available window.
    const thresholdTokens = Math.floor(availableBudget * summarizeThreshold);
    const tailStart = Math.max(0, allMessages.length - keepRecent);
    const preSummarizeEstimate = withMargin(
      computeRawTotal(summaryText, currentUnsummarizedHistory, relatedFiles),
      safetyMargin,
    );

    if (this.summarizer && preSummarizeEstimate > thresholdTokens && tailStart > coveredCount) {
      const sliceToSummarize = allMessages.slice(coveredCount, tailStart);
      try {
        const nextSummary = (
          await this.summarizer({
            previousSummary: summaryText.length > 0 ? summaryText : null,
            messagesToSummarize: sliceToSummarize,
            maxTokens: Math.min(
              SUMMARY_MAX_OUTPUT_TOKENS,
              Math.max(120, Math.floor(availableBudget * 0.15)),
            ),
            signal: options.signal,
          })
        ).trim();

        if (nextSummary.length > 0) {
          const newPrefix = allMessages.slice(0, tailStart);
          const upTo = newPrefix[newPrefix.length - 1];
          if (upTo) {
            const hash = computeCoveredHash(newPrefix);
            const saved = source.saveSummary({
              text: nextSummary,
              coveredCount: tailStart,
              upToMessageId: upTo.id,
              coveredHash: hash,
              tokenEstimate: estimateTokens(nextSummary, this.charsPerToken),
            });
            validSummary = saved;
            coveredCount = saved.coveredCount;
            summaryText = saved.text;
            usedSummary = true;
            leftOut.push({
              kind: 'messages_summarized',
              detail: `Summarized ${sliceToSummarize.length} older message(s) (total covered: ${coveredCount}).`,
            });
            notices.push(`Summarized ${sliceToSummarize.length} older messages.`);
          }
        }
      } catch (err) {
        if (options.signal?.aborted) {
          throw err;
        }
        leftOut.push({
          kind: 'summary_failed_dropped_oldest',
          detail: `Summarizing failed (${err instanceof Error ? err.message : String(err)}); oldest messages may be omitted.`,
        });
        notices.push(
          'Could not summarize older messages; oldest messages will be dropped if needed.',
        );
      }
    }

    // Build working history slice from messages after the valid summary boundary, excluding latestMsg.
    const recentMessages = allMessages
      .slice(coveredCount, Math.max(coveredCount, allMessages.length - 1))
      .map(cloneMessage);

    let totalEstimate = withMargin(
      computeRawTotal(summaryText, recentMessages, relatedFiles),
      safetyMargin,
    );

    // Priority 6: Drop least-relevant related project files first (WP-22 slot).
    while (totalEstimate > availableBudget && relatedFiles.length > 0) {
      const dropped = relatedFiles.pop()!;
      leftOut.push({ kind: 'related_file_dropped', detail: dropped.path });
      totalEstimate = withMargin(
        computeRawTotal(summaryText, recentMessages, relatedFiles),
        safetyMargin,
      );
    }

    // Priority 4: Trim oversized tool results (keep start and end), oldest first.
    if (totalEstimate > availableBudget) {
      for (const msg of recentMessages) {
        if (totalEstimate <= availableBudget) {
          break;
        }
        for (const part of msg.parts) {
          if (part.type === 'toolResult') {
            const before = estimateTokens(part.content, this.charsPerToken);
            const trimmed = trimToolResultText(part.content);
            if (trimmed.trimmed) {
              part.content = trimmed.text;
              const after = estimateTokens(part.content, this.charsPerToken);
              leftOut.push({
                kind: 'tool_result_trimmed',
                detail: `Trimmed tool result ${part.id}`,
                tokensSaved: Math.max(0, before - after),
              });
              totalEstimate = withMargin(
                computeRawTotal(summaryText, recentMessages, relatedFiles),
                safetyMargin,
              );
            }
          }
        }
      }
    }

    // Priority 5: Shorten summary if still over budget.
    if (totalEstimate > availableBudget && summaryText.length > 0) {
      const withoutSummary = withMargin(
        computeRawTotal('', recentMessages, relatedFiles),
        safetyMargin,
      );
      const roomForSummary = Math.max(
        0,
        Math.floor((availableBudget - withoutSummary) / (1 + safetyMargin)),
      );
      if (roomForSummary <= 20) {
        summaryText = '';
        usedSummary = false;
        leftOut.push({
          kind: 'summary_truncated',
          detail: 'Older summary dropped to fit small context window.',
        });
      } else {
        const capped = truncateToTokenCap(summaryText, roomForSummary, this.charsPerToken);
        if (capped.truncated) {
          summaryText = capped.text;
          leftOut.push({
            kind: 'summary_truncated',
            detail: `Older summary shortened to ~${roomForSummary} tokens.`,
          });
        }
      }
      totalEstimate = withMargin(
        computeRawTotal(summaryText, recentMessages, relatedFiles),
        safetyMargin,
      );
    }

    // Last resort: drop oldest recent messages (never dropping latestMsg).
    let droppedCount = 0;
    while (totalEstimate > availableBudget && recentMessages.length > 0) {
      recentMessages.shift();
      droppedCount += 1;
      totalEstimate = withMargin(
        computeRawTotal(summaryText, recentMessages, relatedFiles),
        safetyMargin,
      );
    }
    if (droppedCount > 0) {
      leftOut.push({
        kind: 'messages_dropped',
        detail: `Dropped ${droppedCount} oldest message(s) to fit context window.`,
      });
      notices.push(`Left out ${droppedCount} oldest messages to fit this model.`);
    }

    const finalSystem = buildSystemText({
      basePrompt,
      instructionsText: loaded.instructionsText,
      memoryText: loaded.memoryText,
      skillCatalogText,
      summaryText,
      relatedFiles,
    });

    const finalMessages: CanonicalMessage[] = latestMsg
      ? [...recentMessages, latestMsg]
      : recentMessages;

    return {
      system: finalSystem,
      messages: finalMessages,
      tools,
      tokenEstimate: totalEstimate,
      availableBudget,
      usedSummary,
      leftOut,
      notices,
    };
  }
}
