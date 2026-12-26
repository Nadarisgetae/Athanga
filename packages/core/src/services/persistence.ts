import { z } from 'zod';
import {
  MessagesRepo,
  SettingsRepo,
  ThreadsRepo,
  messagePartSchema,
  messageRoleSchema,
  messageStatusSchema,
  threadModeSchema,
} from '../db/repositories.js';
import type { EventBus } from '../event-bus.js';
import { CoreError, defineMethod, type Router } from '../router.js';
import type { Service } from '../service.js';

const threadSchema = z.strictObject({
  id: z.string(),
  title: z.string(),
  mode: threadModeSchema,
  projectId: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

const messageSchema = z.strictObject({
  id: z.string(),
  threadId: z.string(),
  role: messageRoleSchema,
  parts: z.array(messagePartSchema),
  model: z.string().nullable(),
  status: messageStatusSchema,
  createdAt: z.string(),
  updatedAt: z.string(),
});

export const settingsGetMethod = defineMethod('settings.get', {
  params: z.strictObject({ key: z.string().min(1) }),
  result: z.strictObject({ key: z.string(), value: z.unknown().nullable() }),
});

export const settingsSetMethod = defineMethod('settings.set', {
  params: z.strictObject({ key: z.string().min(1), value: z.unknown() }),
  result: z.strictObject({ ok: z.literal(true) }),
});

export const threadsCreateMethod = defineMethod('threads.create', {
  params: z.strictObject({
    title: z.string().min(1).max(200),
    mode: threadModeSchema.optional(),
    projectId: z.string().nullable().optional(),
  }),
  result: threadSchema,
});

export const threadsListMethod = defineMethod('threads.list', {
  params: z.strictObject({
    projectId: z.string().nullable().optional(),
  }),
  result: z.strictObject({ threads: z.array(threadSchema) }),
});

export const threadsRenameMethod = defineMethod('threads.rename', {
  params: z.strictObject({
    id: z.string().min(1),
    title: z.string().min(1).max(200),
  }),
  result: threadSchema,
});

export const threadsDeleteMethod = defineMethod('threads.delete', {
  params: z.strictObject({ id: z.string().min(1) }),
  result: z.strictObject({ ok: z.literal(true) }),
});

export const messagesListMethod = defineMethod('messages.list', {
  params: z.strictObject({ threadId: z.string().min(1) }),
  result: z.strictObject({ messages: z.array(messageSchema) }),
});

export interface PersistenceHandles {
  settings: SettingsRepo;
  threads: ThreadsRepo;
  messages: MessagesRepo;
}

/**
 * Exposes `settings.*`, `threads.*`, and read-only `messages.list` (owner `M3`).
 * Deliberately exposes NO UI write method for messages so replies cannot be forged.
 */
export class PersistenceService implements Service {
  readonly name = 'persistence';
  private handles: PersistenceHandles | null = null;
  private onClose: (() => void) | null = null;

  constructor(initialHandles?: PersistenceHandles) {
    this.handles = initialHandles ?? null;
  }

  attach(handles: PersistenceHandles, onClose?: () => void): void {
    this.handles = handles;
    this.onClose = onClose ?? null;
  }

  getHandles(): PersistenceHandles | null {
    return this.handles;
  }

  private requireHandles(): PersistenceHandles {
    if (!this.handles) {
      throw new CoreError('ENV_UNAVAILABLE', 'Database is not initialized yet');
    }
    return this.handles;
  }

  register(router: Router, _bus: EventBus): void {
    router.register(settingsGetMethod, 'M3', (params) => ({
      key: params.key,
      value: this.requireHandles().settings.get(params.key),
    }));

    router.register(settingsSetMethod, 'M3', (params) => {
      this.requireHandles().settings.set(params.key, params.value);
      return { ok: true as const };
    });

    router.register(threadsCreateMethod, 'M3', (params) =>
      this.requireHandles().threads.create(params),
    );

    router.register(threadsListMethod, 'M3', (params) => ({
      threads: this.requireHandles().threads.list(params.projectId),
    }));

    router.register(threadsRenameMethod, 'M3', (params) =>
      this.requireHandles().threads.rename(params.id, params.title),
    );

    router.register(threadsDeleteMethod, 'M3', (params) => {
      this.requireHandles().threads.delete(params.id);
      return { ok: true as const };
    });

    router.register(messagesListMethod, 'M3', (params) => ({
      messages: this.requireHandles().messages.listByThread(params.threadId),
    }));
  }

  async stop(): Promise<void> {
    this.onClose?.();
    this.handles = null;
    this.onClose = null;
  }
}
