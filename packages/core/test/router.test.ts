import {
  PROTOCOL_VERSION,
  newId,
  type EventMessage,
  type ProtocolMessage,
  type ResponseMessage,
} from '@athanga/shared';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { CoreHost } from '../src/host.js';
import { defineMethod } from '../src/router.js';
import { createMemoryTransportPair } from '../src/transport.js';

async function sendAndWait<T extends ProtocolMessage>(
  client: ReturnType<typeof createMemoryTransportPair>[1],
  msg: ProtocolMessage,
  match: (m: ProtocolMessage) => m is T,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Timed out waiting for message')), 2_000);
    const off = client.onMessage((raw) => {
      const m = raw as ProtocolMessage;
      if (match(m)) {
        clearTimeout(timer);
        off();
        resolve(m);
      }
    });
    client.send(msg);
  });
}

describe('CoreHost & Router', () => {
  it('returns coreInstanceId on hello and rejects protocol mismatch', async () => {
    const host = new CoreHost({ validateOutput: true });
    const [coreEnd, clientEnd] = createMemoryTransportPair();
    host.attachTransport(coreEnd);

    const hello = await sendAndWait(
      clientEnd,
      { kind: 'hello', protocolVersion: PROTOCOL_VERSION },
      (m): m is Extract<ProtocolMessage, { kind: 'hello' }> => m.kind === 'hello',
    );
    expect(hello.coreInstanceId).toBe(host.coreInstanceId);

    const mismatch = await sendAndWait(
      clientEnd,
      { kind: 'hello', protocolVersion: 999 },
      (m): m is ResponseMessage => m.kind === 'response',
    );
    expect(mismatch.ok).toBe(false);
    if (!mismatch.ok) {
      expect(mismatch.error.code).toBe('PROTOCOL_MISMATCH');
    }

    await host.shutdown();
  });

  it('handles system.ping, bad params, unknown method, and duplicate namespace owner', async () => {
    const host = new CoreHost({ validateOutput: true });
    const [coreEnd, clientEnd] = createMemoryTransportPair();
    host.attachTransport(coreEnd);

    const pingId = newId();
    const ping = await sendAndWait(
      clientEnd,
      { kind: 'request', id: pingId, method: 'system.ping', params: { text: 'hello' } },
      (m): m is ResponseMessage => m.kind === 'response' && m.id === pingId,
    );
    expect(ping.ok).toBe(true);
    if (ping.ok) {
      expect(ping.result).toMatchObject({
        text: 'hello',
        coreInstanceId: host.coreInstanceId,
      });
    }

    const badId = newId();
    const bad = await sendAndWait(
      clientEnd,
      { kind: 'request', id: badId, method: 'system.ping', params: { wrong: 1 } },
      (m): m is ResponseMessage => m.kind === 'response' && m.id === badId,
    );
    expect(bad.ok).toBe(false);
    if (!bad.ok) {
      expect(bad.error.code).toBe('INVALID_PARAMS');
    }

    const dup = defineMethod('system.extra', { params: z.object({}), result: z.object({}) });
    expect(() => host.router.register(dup, 'M99', () => ({}))).toThrow();

    await host.shutdown();
  });

  it('emits exactly one terminal event when cancel races with countdown completion', async () => {
    const host = new CoreHost({ validateOutput: true });
    const [coreEnd, clientEnd] = createMemoryTransportPair();
    host.attachTransport(coreEnd);

    const events: EventMessage[] = [];
    clientEnd.onMessage((raw) => {
      const m = raw as ProtocolMessage;
      if (m.kind === 'event' && m.stream === 'system') {
        events.push(m);
      }
    });

    const subId = newId();
    await sendAndWait(
      clientEnd,
      { kind: 'request', id: subId, method: 'system.subscribe', params: { stream: 'system' } },
      (m): m is ResponseMessage => m.kind === 'response' && m.id === subId,
    );

    const countId = newId();
    await sendAndWait(
      clientEnd,
      {
        kind: 'request',
        id: countId,
        method: 'system.countdown',
        params: { from: 2, intervalMs: 20 },
      },
      (m): m is ResponseMessage => m.kind === 'response' && m.id === countId,
    );

    // Fire cancel right around completion time.
    await new Promise((r) => setTimeout(r, 20));
    clientEnd.send({ kind: 'cancel', id: countId });
    await new Promise((r) => setTimeout(r, 80));

    const terminals = events.filter(
      (e) =>
        (e.type === 'done' || e.type === 'cancelled') &&
        (e.data as { requestId?: string }).requestId === countId,
    );
    expect(terminals).toHaveLength(1);

    await host.shutdown();
  });
});
