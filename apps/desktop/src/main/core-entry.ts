import { CoreHost, type Transport } from '@athanga/core';
import type { ProtocolMessage } from '@athanga/shared';

interface UtilityPortLike {
  on(event: 'message', listener: (ev: { data: unknown }) => void): void;
  on(event: 'close', listener: () => void): void;
  removeListener(event: 'message', listener: (ev: { data: unknown }) => void): void;
  removeListener(event: 'close', listener: () => void): void;
  postMessage(message: unknown): void;
  start(): void;
  close(): void;
}

interface ParentPortLike {
  on(event: 'message', listener: (ev: { data: unknown; ports?: UtilityPortLike[] }) => void): void;
  postMessage(message: unknown): void;
}

const parentPort = (process as NodeJS.Process & { parentPort?: ParentPortLike }).parentPort;

if (!parentPort) {
  process.exit(1);
}

const controlListeners = new Set<(raw: unknown) => void>();

const host = new CoreHost({
  controlPort: {
    send(msg) {
      parentPort.postMessage(msg);
    },
    onMessage(cb) {
      controlListeners.add(cb);
    },
  },
  onShutdownComplete() {
    process.exit(0);
  },
});

let detachActivePort: (() => void) | null = null;
let activePort: UtilityPortLike | null = null;

function wrapUtilityPort(port: UtilityPortLike): Transport {
  const msgWrappers = new Map<(msg: unknown) => void, (ev: { data: unknown }) => void>();
  const closeListeners = new Set<() => void>();

  port.on('close', () => {
    for (const cb of [...closeListeners]) {
      cb();
    }
  });

  return {
    send(msg: ProtocolMessage) {
      port.postMessage(msg);
    },
    onMessage(cb) {
      const wrapper = (ev: { data: unknown }) => cb(ev.data);
      msgWrappers.set(cb, wrapper);
      port.on('message', wrapper);
      return () => {
        msgWrappers.delete(cb);
        port.removeListener('message', wrapper);
      };
    },
    onClose(cb) {
      closeListeners.add(cb);
      return () => {
        closeListeners.delete(cb);
      };
    },
    close() {
      port.close();
    },
  };
}

parentPort.on('message', (event) => {
  const incomingPort = event.ports?.[0];
  if (incomingPort) {
    // Detach prior subscriber WITHOUT cancelling running jobs (reload safety).
    detachActivePort?.();
    activePort?.close();
    activePort = incomingPort;
    const transport = wrapUtilityPort(incomingPort);
    detachActivePort = host.attachTransport(transport);
    incomingPort.start();
    return;
  }

  for (const cb of [...controlListeners]) {
    cb(event.data);
  }
});
