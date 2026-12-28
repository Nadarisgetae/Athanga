import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, relative, resolve } from 'node:path';
import type { CanonicalMessage, CanonicalPart, ModelGateway } from '@athanga/gateway';
import { newId, type Redactor } from '@athanga/shared';
import { z } from 'zod';
import type { ContextEngine } from '../context/engine.js';
import { ThreadConversationSource } from '../context/thread-source.js';
import type {
  MessagePart,
  MessagesRepo,
  ProjectsLookupRepo,
  SummariesRepo,
  ThreadsRepo,
} from '../db/repositories.js';
import { TextBatcher, type EventBus } from '../event-bus.js';
import { CoreError, defineMethod, type Router } from '../router.js';
import type { Service } from '../service.js';

const MAX_ATTACHMENTS = 5;
const MAX_TEXT_ATTACHMENT_CHARS = 200_000;
const MAX_IMAGE_BYTES = 4 * 1024 * 1024;
const PARTIAL_SAVE_INTERVAL_MS = 1_000;
const DEFAULT_CHAT_SYSTEM_PROMPT =
  'You are Athanga, a helpful coding and general-purpose assistant. Be clear, accurate, and concise.';
const TITLE_FALLBACK_LEN = 40;
const TITLE_MAX_LEN = 60;

export const attachmentInputSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('text'),
    name: z.string().min(1).max(200),
    content: z.string().max(MAX_TEXT_ATTACHMENT_CHARS),
  }),
  z.strictObject({
    kind: z.literal('image'),
    name: z.string().min(1).max(200),
    mimeType: z.enum(['image/png', 'image/jpeg', 'image/webp']),
    dataBase64: z.string().min(1).max(6_000_000),
  }),
]);
export type AttachmentInput = z.infer<typeof attachmentInputSchema>;

export const chatSendMethod = defineMethod('chat.send', {
  params: z.strictObject({
    threadId: z.string().min(1),
    text: z.string().max(200_000),
    attachments: z.array(attachmentInputSchema).max(MAX_ATTACHMENTS).optional(),
    model: z.string().min(1).optional(),
  }),
  result: z.strictObject({
    requestId: z.string(),
    userMessageId: z.string(),
    assistantMessageId: z.string(),
  }),
});

export const chatStopMethod = defineMethod('chat.stop', {
  params: z.strictObject({ threadId: z.string().min(1) }),
  result: z.strictObject({ stopped: z.boolean() }),
});

export const chatRegenerateMethod = defineMethod('chat.regenerate', {
  params: z.strictObject({
    threadId: z.string().min(1),
    model: z.string().min(1).optional(),
  }),
  result: z.strictObject({
    requestId: z.string(),
    assistantMessageId: z.string(),
  }),
});

export const chatEditAndResendMethod = defineMethod('chat.editAndResend', {
  params: z.strictObject({
    threadId: z.string().min(1),
    messageId: z.string().min(1),
    text: z.string().min(1).max(200_000),
    model: z.string().min(1).optional(),
  }),
  result: z.strictObject({
    requestId: z.string(),
    userMessageId: z.string(),
    assistantMessageId: z.string(),
  }),
});

export interface ChatServiceHandles {
  threads: ThreadsRepo;
  messages: MessagesRepo;
  summaries: SummariesRepo;
  projects: ProjectsLookupRepo;
  gateway: ModelGateway;
  contextEngine: ContextEngine;
  attachmentsDir: string;
  redactor: Redactor;
  systemPrompt?: string | undefined;
}

function makeFallbackTitle(text: string): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  if (clean.length === 0) {
    return 'New chat';
  }
  return clean.length > TITLE_FALLBACK_LEN ? `${clean.slice(0, TITLE_FALLBACK_LEN - 1)}…` : clean;
}

function sanitizeTitle(raw: string): string | null {
  const cleaned = raw
    .replace(/[\r\n]+/g, ' ')
    .replace(/^["'`]+|["'`]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (cleaned.length < 2) {
    return null;
  }
  return cleaned.length > TITLE_MAX_LEN ? `${cleaned.slice(0, TITLE_MAX_LEN - 1)}…` : cleaned;
}

function extForMime(mimeType: 'image/png' | 'image/jpeg' | 'image/webp'): string {
  switch (mimeType) {
    case 'image/png':
      return 'png';
    case 'image/jpeg':
      return 'jpg';
    case 'image/webp':
      return 'webp';
  }
}

function safeReadAttachmentAsDataUrl(
  attachmentsDir: string,
  fileName: string,
  mimeType: string,
): string | null {
  const root = resolve(attachmentsDir);
  const candidate = isAbsolute(fileName) ? resolve(fileName) : resolve(root, fileName);
  const rel = relative(root, candidate);
  if (rel.length === 0 || rel.startsWith('..') || isAbsolute(rel) || !existsSync(candidate)) {
    return null;
  }
  try {
    const bytes = readFileSync(candidate);
    return `data:${mimeType};base64,${bytes.toString('base64')}`;
  } catch {
    return null;
  }
}

function hydrateImageParts(
  messages: CanonicalMessage[],
  attachmentsDir: string,
): CanonicalMessage[] {
  return messages.map((msg) => ({
    ...msg,
    parts: msg.parts.map((part): CanonicalPart => {
      if (part.type !== 'image' || part.dataUrl.startsWith('data:')) {
        return part;
      }
      const hydrated = safeReadAttachmentAsDataUrl(attachmentsDir, part.dataUrl, part.mimeType);
      return hydrated
        ? { type: 'image', dataUrl: hydrated, mimeType: part.mimeType }
        : { type: 'text', text: `[Missing image attachment: ${part.dataUrl}]` };
    }),
  }));
}

/**
 * Orchestrates Chat mode (`M20`, WP-08): persists user messages & attachments, packs context
 * via M6 `ContextEngine`, streams M5 `ModelGateway` events to `thread:<id>` with `TextBatcher`,
 * clears partial text on `reset` (F-13), supports `stop` during reply/retry, regenerate,
 * edit-and-resend, and best-effort AI chat titles (`CR-003`).
 */
export class ChatService implements Service {
  readonly name = 'chat';

  private handles: ChatServiceHandles | null = null;
  private bus: EventBus | null = null;
  private readonly activeRuns = new Map<string, AbortController>();
  private readonly runningPromises = new Set<Promise<void>>();

  attach(handles: ChatServiceHandles): void {
    this.handles = handles;
  }

  private requireHandles(): { h: ChatServiceHandles; bus: EventBus } {
    if (!this.handles || !this.bus) {
      throw new CoreError('ENV_UNAVAILABLE', 'Chat service is not initialized yet');
    }
    return { h: this.handles, bus: this.bus };
  }

  getActiveRunCount(): number {
    return this.activeRuns.size;
  }

  private hasVisionModel(h: ChatServiceHandles, requestedModel?: string): boolean {
    const models = h.gateway.catalog.list().filter((m) => m.purposes.includes('chat'));
    const statusKeys = new Set(
      h.gateway
        .status()
        .filter((k) => k.state !== 'disabled' && k.purposes.includes('chat'))
        .map((k) => k.providerId),
    );
    const eligible = models.filter((m) => m.vision && statusKeys.has(m.provider));
    if (requestedModel) {
      return eligible.some(
        (m) => m.model === requestedModel || `${m.provider}/${m.model}` === requestedModel,
      );
    }
    return eligible.length > 0;
  }

  private buildUserParts(
    h: ChatServiceHandles,
    text: string,
    attachments?: AttachmentInput[],
  ): {
    parts: MessagePart[];
    hasImage: boolean;
  } {
    const textSections: string[] = [];
    if (text.trim().length > 0) {
      textSections.push(text);
    }

    const imageAttachments: Array<{
      mimeType: 'image/png' | 'image/jpeg' | 'image/webp';
      data: Buffer;
    }> = [];

    for (const att of attachments ?? []) {
      if (att.kind === 'text') {
        textSections.push(`[Attachment: ${att.name}]\n\`\`\`\n${att.content}\n\`\`\``);
      } else {
        const cleanBase64 = att.dataBase64.replace(/^data:[^;]+;base64,/, '');
        const bytes = Buffer.from(cleanBase64, 'base64');
        if (bytes.length === 0 || bytes.length > MAX_IMAGE_BYTES) {
          throw new CoreError('INVALID_PARAMS', `Image "${att.name}" exceeds the 4 MB limit.`);
        }
        imageAttachments.push({ mimeType: att.mimeType, data: bytes });
      }
    }

    const parts: MessagePart[] = [];
    if (textSections.length > 0) {
      parts.push({ type: 'text', text: textSections.join('\n\n') });
    }

    if (imageAttachments.length > 0) {
      mkdirSync(h.attachmentsDir, { recursive: true });
      for (const img of imageAttachments) {
        const fileName = `${newId()}.${extForMime(img.mimeType)}`;
        writeFileSync(join(h.attachmentsDir, fileName), img.data);
        parts.push({ type: 'image', path: fileName, mimeType: img.mimeType });
      }
    }

    if (parts.length === 0) {
      throw new CoreError('INVALID_PARAMS', 'Message cannot be empty.');
    }

    return { parts, hasImage: imageAttachments.length > 0 };
  }

  private startGeneration(params: {
    h: ChatServiceHandles;
    bus: EventBus;
    threadId: string;
    assistantId: string;
    hasImage: boolean;
    model?: string | undefined;
    shouldGenerateTitle: boolean;
    firstUserText: string;
  }): void {
    const { h, bus, threadId, assistantId, hasImage, model, shouldGenerateTitle, firstUserText } =
      params;
    const stream = `thread:${threadId}`;
    const controller = new AbortController();
    this.activeRuns.set(threadId, controller);

    const job = (async () => {
      const source = new ThreadConversationSource({
        threadId,
        threads: h.threads,
        messages: h.messages,
        summaries: h.summaries,
        projects: h.projects,
      });

      const batcher = new TextBatcher((delta) => {
        bus.publish(stream, 'text', { messageId: assistantId, delta });
      }, 50);

      let accumulated = '';
      let activeModelLabel: string | null = null;
      let lastSaveAt = 0;
      let finalized = false;

      const persistPartial = (force = false) => {
        const now = Date.now();
        if (!force && now - lastSaveAt < PARTIAL_SAVE_INTERVAL_MS) {
          return;
        }
        lastSaveAt = now;
        h.messages.updateAssistantParts(
          assistantId,
          accumulated.length > 0 ? [{ type: 'text', text: accumulated }] : [],
        );
      };

      try {
        for await (const ev of h.gateway.chat({
          task: 'code',
          model,
          needs: hasImage ? { vision: true } : undefined,
          signal: controller.signal,
          build: async (candidateModel) => {
            const replyReserve = Math.min(
              2048,
              candidateModel.maxOutputTokens,
              Math.max(256, Math.floor(candidateModel.contextTokens * 0.25)),
            );
            const built = await h.contextEngine.build(source, {
              contextSize: candidateModel.contextTokens,
              replyReserve,
              systemPrompt: h.systemPrompt ?? DEFAULT_CHAT_SYSTEM_PROMPT,
              signal: controller.signal,
            });
            // Strip the empty streaming assistant placeholder row before sending to the model.
            const nonEmpty = built.messages.filter(
              (m, idx) =>
                !(
                  idx === built.messages.length - 1 &&
                  m.role === 'assistant' &&
                  m.parts.length === 0
                ),
            );
            const hydrated = hydrateImageParts(nonEmpty, h.attachmentsDir);
            return {
              model: candidateModel.model,
              system: built.system,
              messages: hydrated,
              maxOutputTokens: replyReserve,
            };
          },
        })) {
          if (ev.type === 'start') {
            activeModelLabel = `${ev.provider}/${ev.model}`;
            h.messages.setModel(assistantId, activeModelLabel);
            bus.publish(stream, 'start', {
              messageId: assistantId,
              provider: ev.provider,
              model: ev.model,
            });
          } else if (ev.type === 'text') {
            accumulated += ev.delta;
            batcher.push(ev.delta);
            persistPartial(false);
          } else if (ev.type === 'reasoning') {
            bus.publish(stream, 'reasoning', {
              messageId: assistantId,
              delta: ev.delta,
            });
          } else if (ev.type === 'retry') {
            batcher.flush();
            bus.publish(stream, 'retry', {
              messageId: assistantId,
              attempt: ev.attempt,
              max: ev.max,
              reason: h.redactor.redact(ev.reason),
            });
          } else if (ev.type === 'reset') {
            // F-13: discard buffered deltas and wipe partial reply in DB + UI.
            batcher.clear();
            accumulated = '';
            lastSaveAt = 0;
            h.messages.resetAssistantParts(assistantId);
            bus.publish(stream, 'reset', { messageId: assistantId });
          } else if (ev.type === 'switched') {
            batcher.flush();
            bus.publish(stream, 'switched', {
              messageId: assistantId,
              from: ev.from,
              to: ev.to,
            });
          } else if (ev.type === 'done') {
            batcher.flush();
            h.messages.finalizeMessage(
              assistantId,
              'done',
              accumulated.length > 0 ? [{ type: 'text', text: accumulated }] : [],
              activeModelLabel,
            );
            finalized = true;
            bus.publish(stream, 'done', {
              messageId: assistantId,
              model: activeModelLabel,
            });
          } else if (ev.type === 'error') {
            batcher.flush();
            const status = ev.code === 'CANCELLED' ? 'cancelled' : 'failed';
            h.messages.finalizeMessage(
              assistantId,
              status,
              accumulated.length > 0 ? [{ type: 'text', text: accumulated }] : [],
              activeModelLabel,
            );
            finalized = true;
            bus.publish(stream, 'error', {
              messageId: assistantId,
              code: ev.code,
              message: h.redactor.redact(ev.message),
            });
          }
        }

        if (!finalized) {
          batcher.flush();
          const status = controller.signal.aborted ? 'cancelled' : 'failed';
          h.messages.finalizeMessage(
            assistantId,
            status,
            accumulated.length > 0 ? [{ type: 'text', text: accumulated }] : [],
            activeModelLabel,
          );
          bus.publish(stream, status === 'cancelled' ? 'error' : 'done', {
            messageId: assistantId,
            ...(status === 'cancelled'
              ? { code: 'CANCELLED', message: 'Request cancelled' }
              : { model: activeModelLabel }),
          });
        }
      } catch (err) {
        batcher.flush();
        const isCancelled = controller.signal.aborted;
        const message = h.redactor.redact(err instanceof Error ? err.message : String(err));
        if (!finalized) {
          h.messages.finalizeMessage(
            assistantId,
            isCancelled ? 'cancelled' : 'failed',
            accumulated.length > 0 ? [{ type: 'text', text: accumulated }] : [],
            activeModelLabel,
          );
        }
        bus.publish(stream, 'error', {
          messageId: assistantId,
          code: isCancelled ? 'CANCELLED' : 'PROVIDER_UNAVAILABLE',
          message: isCancelled ? 'Request cancelled' : message,
        });
      } finally {
        batcher.flush();
        if (this.activeRuns.get(threadId) === controller) {
          this.activeRuns.delete(threadId);
        }
      }

      // CR-003: one-time best-effort AI title generation after the first successful reply.
      if (
        shouldGenerateTitle &&
        finalized &&
        !controller.signal.aborted &&
        accumulated.length > 0
      ) {
        await this.generateAiTitle(h, bus, threadId, firstUserText, accumulated);
      }
    })();

    this.runningPromises.add(job);
    void job.finally(() => {
      this.runningPromises.delete(job);
    });
  }

  private async generateAiTitle(
    h: ChatServiceHandles,
    bus: EventBus,
    threadId: string,
    userText: string,
    assistantText: string,
  ): Promise<void> {
    try {
      const prompt = [
        'Write a short 3 to 6 word title for this chat. Reply with ONLY the title, no quotes.',
        `User: ${userText.slice(0, 400)}`,
        `Assistant: ${assistantText.slice(0, 400)}`,
      ].join('\n');
      let titleRaw = '';
      for await (const ev of h.gateway.chat({
        task: 'fast',
        build: (m) => ({
          model: m.model,
          maxOutputTokens: 32,
          messages: [{ role: 'user', parts: [{ type: 'text', text: prompt }] }],
        }),
      })) {
        if (ev.type === 'reset') {
          titleRaw = '';
        } else if (ev.type === 'text') {
          titleRaw += ev.delta;
        } else if (ev.type === 'error') {
          return;
        }
      }
      const cleanTitle = sanitizeTitle(titleRaw);
      if (cleanTitle && h.threads.getById(threadId)) {
        h.threads.rename(threadId, cleanTitle);
        bus.publish(`thread:${threadId}`, 'title', { title: cleanTitle });
      }
    } catch {
      // Silently keep the 40-char fallback title (CR-003 + F-33).
    }
  }

  register(router: Router, bus: EventBus): void {
    this.bus = bus;

    router.register(chatSendMethod, 'M20', (params) => {
      const { h, bus: activeBus } = this.requireHandles();
      const thread = h.threads.getById(params.threadId);
      if (!thread) {
        throw new CoreError('NOT_FOUND', `Thread not found: ${params.threadId}`);
      }
      if (this.activeRuns.has(params.threadId)) {
        throw new CoreError('INVALID_PARAMS', 'A reply is already generating in this chat.');
      }

      const hasImageAttachment = (params.attachments ?? []).some((a) => a.kind === 'image');
      if (hasImageAttachment && !this.hasVisionModel(h, params.model)) {
        throw new CoreError(
          'INVALID_PARAMS',
          'No vision-capable model is available for the selected option. Pick a vision model or remove the image.',
        );
      }

      const existingCount = h.messages.listByThread(params.threadId).length;
      const { parts, hasImage } = this.buildUserParts(h, params.text, params.attachments);
      const userMsg = h.messages.appendUserMessage(params.threadId, parts);

      // Immediate 40-char fallback title for a brand-new chat (replaced once AI title succeeds).
      const isFirstMessage = existingCount === 0 && thread.title === 'New chat';
      if (isFirstMessage) {
        const fallback = makeFallbackTitle(params.text);
        h.threads.rename(params.threadId, fallback);
        activeBus.publish(`thread:${params.threadId}`, 'title', { title: fallback });
      }

      const assistantMsg = h.messages.createStreamingAssistantMessage(
        params.threadId,
        params.model ?? null,
      );
      const requestId = newId();

      this.startGeneration({
        h,
        bus: activeBus,
        threadId: params.threadId,
        assistantId: assistantMsg.id,
        hasImage,
        model: params.model,
        shouldGenerateTitle: isFirstMessage,
        firstUserText: params.text,
      });

      return {
        requestId,
        userMessageId: userMsg.id,
        assistantMessageId: assistantMsg.id,
      };
    });

    router.register(chatStopMethod, 'M20', (params) => {
      const controller = this.activeRuns.get(params.threadId);
      if (!controller) {
        return { stopped: false };
      }
      controller.abort();
      return { stopped: true };
    });

    router.register(chatRegenerateMethod, 'M20', (params) => {
      const { h, bus: activeBus } = this.requireHandles();
      if (!h.threads.getById(params.threadId)) {
        throw new CoreError('NOT_FOUND', `Thread not found: ${params.threadId}`);
      }
      if (this.activeRuns.has(params.threadId)) {
        throw new CoreError('INVALID_PARAMS', 'Stop the current reply before regenerating.');
      }

      const all = h.messages.listByThread(params.threadId);
      const lastMsg = all[all.length - 1];
      if (lastMsg && lastMsg.role === 'assistant') {
        h.messages.deleteFrom(params.threadId, lastMsg.id, h.attachmentsDir);
      }

      const remaining = h.messages.listByThread(params.threadId);
      const lastUser = [...remaining].reverse().find((m) => m.role === 'user');
      if (!lastUser) {
        throw new CoreError('INVALID_PARAMS', 'No user message to regenerate from.');
      }
      const hasImage = lastUser.parts.some((p) => p.type === 'image');
      if (hasImage && !this.hasVisionModel(h, params.model)) {
        throw new CoreError(
          'INVALID_PARAMS',
          'No vision-capable model is available for this image message.',
        );
      }

      const assistantMsg = h.messages.createStreamingAssistantMessage(
        params.threadId,
        params.model ?? null,
      );
      const requestId = newId();
      this.startGeneration({
        h,
        bus: activeBus,
        threadId: params.threadId,
        assistantId: assistantMsg.id,
        hasImage,
        model: params.model,
        shouldGenerateTitle: false,
        firstUserText: '',
      });

      return { requestId, assistantMessageId: assistantMsg.id };
    });

    router.register(chatEditAndResendMethod, 'M20', (params) => {
      const { h, bus: activeBus } = this.requireHandles();
      if (!h.threads.getById(params.threadId)) {
        throw new CoreError('NOT_FOUND', `Thread not found: ${params.threadId}`);
      }
      if (this.activeRuns.has(params.threadId)) {
        throw new CoreError('INVALID_PARAMS', 'Stop the current reply before editing.');
      }

      const target = h.messages.getById(params.messageId);
      if (!target || target.threadId !== params.threadId || target.role !== 'user') {
        throw new CoreError('NOT_FOUND', `User message not found: ${params.messageId}`);
      }

      // Preserve existing images if any? Replace with the edited text cleanly.
      h.messages.deleteFrom(params.threadId, params.messageId, h.attachmentsDir);
      const userMsg = h.messages.appendUserMessage(params.threadId, [
        { type: 'text', text: params.text },
      ]);
      const assistantMsg = h.messages.createStreamingAssistantMessage(
        params.threadId,
        params.model ?? null,
      );
      const requestId = newId();
      this.startGeneration({
        h,
        bus: activeBus,
        threadId: params.threadId,
        assistantId: assistantMsg.id,
        hasImage: false,
        model: params.model,
        shouldGenerateTitle: false,
        firstUserText: params.text,
      });

      return {
        requestId,
        userMessageId: userMsg.id,
        assistantMessageId: assistantMsg.id,
      };
    });
  }

  async stop(): Promise<void> {
    for (const controller of this.activeRuns.values()) {
      controller.abort();
    }
    if (this.runningPromises.size > 0) {
      await Promise.allSettled([...this.runningPromises]);
    }
    this.activeRuns.clear();
  }
}
