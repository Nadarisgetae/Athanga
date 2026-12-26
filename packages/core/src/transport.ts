import type { ProtocolMessage } from '@athanga/shared';

/** Bidirectional message transport between Core and a client (MessagePort, memory, or future socket). */
export interface Transport {
  send(msg: ProtocolMessage): void;
  onMessage(cb: (msg: unknown) => void): () => void;
  onClose(cb: () => void): () => void;
  close(): void;
}

/** Creates a pair of connected in-memory transports for plain-Node tests (no Electron). */
export function createMemoryTransportPair(): [Transport, Transport] {
  let closed = false;
  const aListeners = new Set<(msg: unknown) => void>();
  const bListeners = new Set<(msg: unknown) => void>();
  const aClose = new Set<() => void>();
  const bClose = new Set<() => void>();

  const fireClose = () => {
    if (closed) {
      return;
    }
    closed = true;
    for (const cb of [...aClose]) {
      cb();
    }
    for (const cb of [...bClose]) {
      cb();
    }
  };

  const makeEnd = (
    ownMsg: Set<(msg: unknown) => void>,
    peerMsg: Set<(msg: unknown) => void>,
    ownClose: Set<() => void>,
  ): Transport => ({
    send(msg) {
      if (closed) {
        return;
      }
      // Deliver asynchronously on a microtask to mirror real IPC boundaries.
      queueMicrotask(() => {
        if (closed) {
          return;
        }
        for (const cb of [...peerMsg]) {
          cb(msg);
        }
      });
    },
    onMessage(cb) {
      ownMsg.add(cb);
      return () => ownMsg.delete(cb);
    },
    onClose(cb) {
      ownClose.add(cb);
      return () => ownClose.delete(cb);
    },
    close() {
      fireClose();
    },
  });

  return [makeEnd(aListeners, bListeners, aClose), makeEnd(bListeners, aListeners, bClose)];
}
