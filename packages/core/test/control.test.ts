import { newId, type ControlMessage } from '@athanga/shared';
import { describe, expect, it, vi } from 'vitest';
import { ControlChannel, type ControlPort } from '../src/control.js';

function createFakeControlPort(): ControlPort & {
  sent: ControlMessage[];
  emit(msg: unknown): void;
} {
  const listeners: Array<(raw: unknown) => void> = [];
  const port = {
    sent: [] as ControlMessage[],
    send(msg: ControlMessage) {
      port.sent.push(msg);
    },
    onMessage(cb: (raw: unknown) => void) {
      listeners.push(cb);
    },
    emit(msg: unknown) {
      for (const cb of listeners) {
        cb(msg);
      }
    },
  };
  return port;
}

describe('ControlChannel', () => {
  it('handles paths, folderGrant, activeRuns, and shutdown', async () => {
    const port = createFakeControlPort();
    const onPaths = vi.fn();
    const onShutdown = vi.fn();

    const channel = new ControlChannel({
      port,
      handlers: {
        onPaths,
        onShutdown,
        getActiveRunsCount: () => 2,
      },
    });

    port.emit({ kind: 'paths', dataDir: 'C:\\data', logsDir: 'C:\\logs' });
    port.emit({ kind: 'folderGrant', path: 'C:\\repo' });
    const reqId = newId();
    port.emit({ kind: 'activeRuns', id: reqId });
    port.emit({ kind: 'shutdown' });

    await Promise.resolve();
    expect(onPaths).toHaveBeenCalledWith({ dataDir: 'C:\\data', logsDir: 'C:\\logs' });
    expect(channel.hasFolderGrant('C:\\repo')).toBe(true);
    expect(channel.hasFolderGrant('C:\\other')).toBe(false);
    expect(port.sent).toContainEqual({ kind: 'activeRunsResult', id: reqId, count: 2 });
    expect(onShutdown).toHaveBeenCalledTimes(1);
  });

  it('resolves encrypt/decrypt responses and rejects on timeout', async () => {
    const port = createFakeControlPort();
    const channel = new ControlChannel({
      port,
      requestTimeoutMs: 50,
      handlers: {
        onPaths: () => {},
        onShutdown: () => {},
        getActiveRunsCount: () => 0,
      },
    });

    const encPromise = channel.encrypt('secret');
    const encReq = port.sent[0] as Extract<ControlMessage, { kind: 'encrypt' }>;
    port.emit({ kind: 'cryptoResult', id: encReq.id, ok: true, value: 'CIPHER' });
    expect(await encPromise).toBe('CIPHER');

    await expect(channel.decrypt('CIPHER')).rejects.toThrow(/timed out/);
    channel.dispose();
  });
});
