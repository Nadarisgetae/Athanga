import type { EventMessage } from '@athanga/shared';
import { describe, expect, it } from 'vitest';
import { EventBus, TextBatcher } from '../src/event-bus.js';
import { createMemoryTransportPair } from '../src/transport.js';

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
}

describe('EventBus', () => {
  it('assigns monotonic sequence numbers and replays without dupes or gaps', async () => {
    const bus = new EventBus();
    const [coreEnd, clientEnd] = createMemoryTransportPair();
    const received: EventMessage[] = [];
    clientEnd.onMessage((m) => received.push(m as EventMessage));

    bus.publish('system', 'tick', { value: 3 });
    bus.publish('system', 'tick', { value: 2 });
    bus.publish('system', 'tick', { value: 1 });

    const sub = bus.subscribe(coreEnd, 'system', 1);
    expect(sub).toEqual({ ok: true, stream: 'system', latestSeq: 3, replayedCount: 2 });

    bus.publish('system', 'done', { value: 0 });
    await flushMicrotasks();

    expect(received.map((e) => e.seq)).toEqual([2, 3, 4]);
  });

  it('reports REPLAY_GAP when buffer overflows by event count', () => {
    const bus = new EventBus({ maxEventsPerStream: 2 });
    const [coreEnd] = createMemoryTransportPair();

    bus.publish('system', 'tick', { v: 1 });
    bus.publish('system', 'tick', { v: 2 });
    bus.publish('system', 'tick', { v: 3 });

    const gap = bus.subscribe(coreEnd, 'system', 0);
    expect(gap).toEqual({
      ok: false,
      code: 'REPLAY_GAP',
      stream: 'system',
      earliestSeq: 2,
      latestSeq: 3,
    });

    const exact = bus.subscribe(coreEnd, 'system', 1);
    expect(exact).toEqual({ ok: true, stream: 'system', latestSeq: 3, replayedCount: 2 });
  });

  it('reports REPLAY_GAP when buffer overflows by byte cap', () => {
    const bus = new EventBus({ maxEventsPerStream: 100, maxBytesPerStream: 200 });
    const [coreEnd] = createMemoryTransportPair();

    bus.publish('system', 'log', { msg: 'a'.repeat(80) });
    bus.publish('system', 'log', { msg: 'b'.repeat(80) });

    const gap = bus.subscribe(coreEnd, 'system', 0);
    expect(gap.ok).toBe(false);
    if (!gap.ok) {
      expect(gap.code).toBe('REPLAY_GAP');
    }
  });

  it('detaches subscribers on transport close without stopping publishing', () => {
    const bus = new EventBus();
    const [coreEnd] = createMemoryTransportPair();

    bus.subscribe(coreEnd, 'system', 0);
    expect(bus.subscriberCount('system')).toBe(1);

    bus.detachTransport(coreEnd);
    expect(bus.subscriberCount('system')).toBe(0);

    const next = bus.publish('system', 'tick', { v: 99 });
    expect(next.seq).toBe(1);
  });

  it('flushes TextBatcher before terminal events', () => {
    const order: string[] = [];
    const batcher = new TextBatcher((delta) => order.push(`text:${delta}`), 10_000);

    batcher.push('Hel');
    batcher.push('lo');
    expect(order).toEqual([]);

    batcher.flush();
    order.push('done');

    expect(order).toEqual(['text:Hello', 'done']);
  });
});
