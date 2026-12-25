import { describe, expect, it, vi } from 'vitest';
import type { ControlMessage } from '@athanga/shared';
import { CoreSupervisor, type CoreProcessHandle } from '../src/main/core-supervisor.js';
import type { CoreStatus } from '../src/shared/shell-types.js';

interface FakeHandle extends CoreProcessHandle {
  sent: ControlMessage[];
  killed: boolean;
  emitMessage(msg: unknown): void;
  emitExit(code: number): void;
}

function createFakeHandle(): FakeHandle {
  const msgListeners: Array<(msg: unknown) => void> = [];
  const exitListeners: Array<(code: number) => void> = [];
  const handle: FakeHandle = {
    sent: [],
    killed: false,
    send(msg) {
      handle.sent.push(msg);
    },
    onMessage(cb) {
      msgListeners.push(cb);
    },
    onExit(cb) {
      exitListeners.push(cb);
    },
    kill() {
      handle.killed = true;
      for (const cb of exitListeners) {
        cb(1);
      }
    },
    emitMessage(msg) {
      for (const cb of msgListeners) {
        cb(msg);
      }
    },
    emitExit(code) {
      for (const cb of exitListeners) {
        cb(code);
      }
    },
  };
  return handle;
}

describe('CoreSupervisor', () => {
  it('sends paths, transitions to ready, and forwards folderGrant', () => {
    const handles: FakeHandle[] = [];
    const statuses: CoreStatus[] = [];
    const supervisor = new CoreSupervisor({
      dataDir: 'C:\\data',
      logsDir: 'C:\\logs',
      spawnCore: () => {
        const h = createFakeHandle();
        handles.push(h);
        return h;
      },
      onStatus: (s) => statuses.push(s),
    });

    supervisor.start();
    expect(handles[0]?.sent[0]).toEqual({
      kind: 'paths',
      dataDir: 'C:\\data',
      logsDir: 'C:\\logs',
    });
    expect(supervisor.getStatus()).toEqual({ state: 'starting' });

    handles[0]?.emitMessage({ kind: 'ready' });
    expect(supervisor.getStatus()).toEqual({ state: 'ready' });

    expect(supervisor.sendFolderGrant('C:\\project')).toBe(true);
    expect(handles[0]?.sent[1]).toEqual({ kind: 'folderGrant', path: 'C:\\project' });
    expect(statuses.map((s) => s.state)).toEqual(['starting', 'ready']);
  });

  it('restarts up to 3 times in a minute and then enters failed state', async () => {
    let time = 1_000;
    const handles: FakeHandle[] = [];
    const wait = vi.fn(async () => {});
    const supervisor = new CoreSupervisor({
      dataDir: 'C:\\data',
      logsDir: 'C:\\logs',
      maxRestarts: 3,
      restartWindowMs: 60_000,
      now: () => time,
      wait,
      spawnCore: () => {
        const h = createFakeHandle();
        handles.push(h);
        return h;
      },
    });

    supervisor.start();
    for (let i = 0; i < 3; i += 1) {
      time += 1_000;
      handles[i]?.emitExit(1);
      await Promise.resolve();
      await Promise.resolve();
    }

    expect(handles).toHaveLength(4);
    expect(wait).toHaveBeenCalledTimes(3);

    // 4th crash inside 1 minute stops restarting and marks failed.
    time += 1_000;
    handles[3]?.emitExit(1);
    await Promise.resolve();

    const final = supervisor.getStatus();
    expect(final.state).toBe('failed');
    if (final.state === 'failed') {
      expect(final.logPath).toBe('C:\\logs');
    }
    expect(supervisor.sendFolderGrant('C:\\nope')).toBe(false);
  });

  it('resets the restart window after 60 seconds', async () => {
    let time = 0;
    const handles: FakeHandle[] = [];
    const supervisor = new CoreSupervisor({
      dataDir: 'C:\\data',
      logsDir: 'C:\\logs',
      maxRestarts: 3,
      restartWindowMs: 60_000,
      now: () => time,
      wait: async () => {},
      spawnCore: () => {
        const h = createFakeHandle();
        handles.push(h);
        return h;
      },
    });

    supervisor.start();
    for (let i = 0; i < 3; i += 1) {
      handles[i]?.emitExit(1);
      await Promise.resolve();
      await Promise.resolve();
    }

    time = 120_000;
    handles[3]?.emitExit(1);
    await Promise.resolve();
    await Promise.resolve();

    expect(handles).toHaveLength(5);
    expect(supervisor.getStatus().state).toBe('starting');
  });

  it('sends shutdown cleanly and does not restart', async () => {
    const handles: FakeHandle[] = [];
    const supervisor = new CoreSupervisor({
      dataDir: 'C:\\data',
      logsDir: 'C:\\logs',
      shutdownTimeoutMs: 500,
      spawnCore: () => {
        const h = createFakeHandle();
        handles.push(h);
        return h;
      },
    });

    supervisor.start();
    handles[0]?.emitMessage({ kind: 'ready' });

    const shutdownPromise = supervisor.shutdown();
    expect(handles[0]?.sent.at(-1)).toEqual({ kind: 'shutdown' });
    handles[0]?.emitExit(0);
    await shutdownPromise;

    expect(handles).toHaveLength(1);
    expect(handles[0]?.killed).toBe(false);
  });

  it('force-kills Core when shutdown times out', async () => {
    const handle: FakeHandle = {
      ...createFakeHandle(),
      kill: vi.fn(),
    };
    const supervisor = new CoreSupervisor({
      dataDir: 'C:\\data',
      logsDir: 'C:\\logs',
      shutdownTimeoutMs: 50,
      spawnCore: () => handle,
    });

    supervisor.start();
    const shutdownPromise = supervisor.shutdown();
    setTimeout(() => handle.emitExit(1), 80);
    await shutdownPromise;

    expect(handle.kill).toHaveBeenCalledTimes(1);
  });
});
