import { streamNameSchema, type EventMessage } from '@athanga/shared';
import type { Transport } from './transport.js';

export interface EventBusOptions {
  /** Max events retained per stream in the memory replay buffer (default 1000). */
  maxEventsPerStream?: number | undefined;
  /** Max UTF-8 JSON bytes retained per stream in the memory replay buffer (default 2 MB). */
  maxBytesPerStream?: number | undefined;
  /** Optional hook to validate outgoing event payloads in dev/tests. */
  onPublishValidate?: ((event: EventMessage) => void) | undefined;
}

export type SubscribeResult =
  | { ok: true; stream: string; latestSeq: number; replayedCount: number }
  | { ok: false; code: 'REPLAY_GAP'; stream: string; earliestSeq: number; latestSeq: number };

interface BufferedEntry {
  event: EventMessage;
  bytes: number;
}

interface StreamState {
  nextSeq: number;
  lastEvictedSeq: number;
  totalBytes: number;
  buffer: BufferedEntry[];
  subscribers: Set<Transport>;
}

const DEFAULT_MAX_EVENTS = 1_000;
const DEFAULT_MAX_BYTES = 2 * 1024 * 1024;

/**
 * In-memory event bus with numbered streams, count- and byte-bounded replay buffers,
 * explicit `REPLAY_GAP` reporting (CR-005), and safe transport detachment on close.
 */
export class EventBus {
  private readonly maxEvents: number;
  private readonly maxBytes: number;
  private readonly onPublishValidate: ((event: EventMessage) => void) | undefined;
  private readonly streams = new Map<string, StreamState>();

  constructor(options: EventBusOptions = {}) {
    this.maxEvents = options.maxEventsPerStream ?? DEFAULT_MAX_EVENTS;
    this.maxBytes = options.maxBytesPerStream ?? DEFAULT_MAX_BYTES;
    this.onPublishValidate = options.onPublishValidate;
  }

  private getOrCreate(stream: string): StreamState {
    if (!streamNameSchema.safeParse(stream).success) {
      throw new Error(`Invalid stream name: ${stream}`);
    }
    let state = this.streams.get(stream);
    if (!state) {
      state = {
        nextSeq: 1,
        lastEvictedSeq: 0,
        totalBytes: 0,
        buffer: [],
        subscribers: new Set(),
      };
      this.streams.set(stream, state);
    }
    return state;
  }

  /** Publishes an event on `stream`, assigns the next sequence number, buffers it, and fans out. */
  publish(stream: string, type: string, data: unknown): EventMessage {
    const state = this.getOrCreate(stream);
    const event: EventMessage = {
      kind: 'event',
      stream,
      seq: state.nextSeq,
      type,
      data,
    };
    this.onPublishValidate?.(event);
    state.nextSeq += 1;

    const bytes = Buffer.byteLength(JSON.stringify(event), 'utf8');
    if (bytes > this.maxBytes || this.maxEvents === 0) {
      // Event cannot fit in the buffer: drop older entries and mark it evicted.
      state.buffer.length = 0;
      state.totalBytes = 0;
      state.lastEvictedSeq = event.seq;
    } else {
      state.buffer.push({ event, bytes });
      state.totalBytes += bytes;
      while (state.buffer.length > this.maxEvents || state.totalBytes > this.maxBytes) {
        const evicted = state.buffer.shift();
        if (!evicted) {
          break;
        }
        state.totalBytes -= evicted.bytes;
        state.lastEvictedSeq = evicted.event.seq;
      }
    }

    for (const sub of [...state.subscribers]) {
      sub.send(event);
    }
    return event;
  }

  /**
   * Subscribes `transport` to `stream` and replays events with `seq > afterSeq`.
   * Returns `REPLAY_GAP` if `afterSeq` predates evicted events instead of silently skipping.
   */
  subscribe(transport: Transport, stream: string, afterSeq?: number): SubscribeResult {
    const state = this.getOrCreate(stream);
    const latestSeq = state.nextSeq - 1;

    if (afterSeq !== undefined && afterSeq < state.lastEvictedSeq) {
      return {
        ok: false,
        code: 'REPLAY_GAP',
        stream,
        earliestSeq: state.lastEvictedSeq + 1,
        latestSeq,
      };
    }

    state.subscribers.add(transport);

    let replayedCount = 0;
    if (afterSeq !== undefined) {
      for (const entry of state.buffer) {
        if (entry.event.seq > afterSeq) {
          transport.send(entry.event);
          replayedCount += 1;
        }
      }
    }

    return {
      ok: true,
      stream,
      latestSeq,
      replayedCount,
    };
  }

  /** Removes a transport from all stream subscriptions without cancelling running jobs. */
  detachTransport(transport: Transport): void {
    for (const state of this.streams.values()) {
      state.subscribers.delete(transport);
    }
  }

  /** Returns the current subscriber count for a stream (used in tests). */
  subscriberCount(stream: string): number {
    return this.streams.get(stream)?.subscribers.size ?? 0;
  }

  /** Returns the latest sequence number published on a stream (0 if none). */
  getLatestSeq(stream: string): number {
    const state = this.streams.get(stream);
    return state ? state.nextSeq - 1 : 0;
  }
}

/**
 * Batches rapid text deltas (default 50 ms) to keep the UI responsive.
 * Callers MUST call `flush()` before sending any terminal event (`done` / `error`).
 */
export class TextBatcher {
  private readonly emit: (delta: string) => void;
  private readonly intervalMs: number;
  private pending = '';
  private timer: NodeJS.Timeout | undefined;

  constructor(emit: (delta: string) => void, intervalMs = 50) {
    this.emit = emit;
    this.intervalMs = intervalMs;
  }

  push(delta: string): void {
    if (delta.length === 0) {
      return;
    }
    this.pending += delta;
    if (!this.timer) {
      this.timer = setTimeout(() => {
        this.timer = undefined;
        this.drain();
      }, this.intervalMs);
    }
  }

  /** Immediately emits any buffered text and clears the pending timer. */
  flush(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    this.drain();
  }

  /** Discards any buffered text and cancels the pending timer (used on gateway `reset`, F-13). */
  clear(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    this.pending = '';
  }

  private drain(): void {
    if (this.pending.length === 0) {
      return;
    }
    const text = this.pending;
    this.pending = '';
    this.emit(text);
  }
}
