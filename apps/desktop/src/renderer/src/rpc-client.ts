import {
  PROTOCOL_VERSION,
  newId,
  type AppErrorPayload,
  type EventMessage,
  type ProtocolMessage,
} from '@athanga/shared';

interface PendingCall {
  resolve: (result: unknown) => void;
  reject: (err: AppErrorPayload) => void;
}

interface StoredState {
  coreInstanceId: string | null;
  lastSeq: Record<string, number>;
}

const STORAGE_KEY = 'athanga:rpc-state';

function loadState(): StoredState {
  try {
    const raw = sessionStorage.getItem(STORAGE_KEY);
    if (!raw) {
      return { coreInstanceId: null, lastSeq: {} };
    }
    const parsed = JSON.parse(raw) as Partial<StoredState>;
    return {
      coreInstanceId: typeof parsed.coreInstanceId === 'string' ? parsed.coreInstanceId : null,
      lastSeq: parsed.lastSeq && typeof parsed.lastSeq === 'object' ? parsed.lastSeq : {},
    };
  } catch {
    return { coreInstanceId: null, lastSeq: {} };
  }
}

function saveState(state: StoredState): void {
  try {
    sessionStorage.setItem(STORAGE_KEY, JSON.stringify(state));
  } catch {
    // Ignore storage quota or restricted mode errors.
  }
}

export interface RpcClientHandlers {
  onReady?: ((info: { coreInstanceId: string; restarted: boolean }) => void) | undefined;
  onEvent?: ((event: EventMessage) => void) | undefined;
  onReplayGap?: ((message: string) => void) | undefined;
}

/**
 * Lightweight renderer RPC client over Electron `MessagePort`.
 * Tracks `coreInstanceId` and per-stream `lastSeq` in `sessionStorage` so window reloads
 * replay seamlessly while Core restarts trigger `CORE_RESTARTED` and reset sequence state.
 */
export class RendererRpcClient {
  private port: MessagePort | null = null;
  private state: StoredState = loadState();
  private readonly pending = new Map<string, PendingCall>();
  private readonly handlers: RpcClientHandlers;
  private coreInstanceId: string | null = null;

  constructor(handlers: RpcClientHandlers = {}) {
    this.handlers = handlers;
  }

  getCoreInstanceId(): string | null {
    return this.coreInstanceId;
  }

  /** Attaches a newly delivered `MessagePort` and begins the `hello` handshake. */
  attachPort(port: MessagePort): void {
    this.rejectAllPending('CORE_RESTARTED', 'Core connection replaced');
    this.port?.close();
    this.port = port;

    port.onmessage = (event: MessageEvent<unknown>) => {
      this.handleMessage(event.data);
    };
    port.start();

    port.postMessage({
      kind: 'hello',
      protocolVersion: PROTOCOL_VERSION,
    } satisfies ProtocolMessage);
  }

  /** Closes the active port without aborting Core jobs (safe on window unload). */
  detach(): void {
    this.rejectAllPending('CANCELLED', 'Client detached');
    this.port?.close();
    this.port = null;
  }

  /** Fails all pending calls when Main detects Core crashed or is restarting. */
  markCoreRestarting(): void {
    this.rejectAllPending('CORE_RESTARTED', 'Core restarted while request was pending');
  }

  /** Sends a typed RPC request with a fresh UUID. */
  request<TResult = unknown>(
    method: string,
    params: unknown,
  ): Promise<{ id: string; result: TResult }> {
    const port = this.port;
    if (!port) {
      return Promise.reject({
        code: 'CORE_RESTARTED',
        message: 'Not connected to Core',
        retryable: true,
      } satisfies AppErrorPayload);
    }

    const id = newId();
    return new Promise<{ id: string; result: TResult }>((resolve, reject) => {
      this.pending.set(id, {
        resolve: (value) => resolve({ id, result: value as TResult }),
        reject,
      });
      port.postMessage({
        kind: 'request',
        id,
        method,
        params,
      } satisfies ProtocolMessage);
    });
  }

  /** Sends a cancel message for an active request/stream UUID. */
  cancel(id: string): void {
    this.port?.postMessage({ kind: 'cancel', id } satisfies ProtocolMessage);
  }

  /** Subscribes to `stream`, replaying from the last seen sequence number if known. */
  async subscribe(stream: string): Promise<void> {
    const afterSeq = this.state.lastSeq[stream];
    try {
      await this.request('system.subscribe', {
        stream,
        ...(afterSeq !== undefined ? { afterSeq } : {}),
      });
    } catch (err) {
      const payload = err as AppErrorPayload;
      if (payload?.code === 'REPLAY_GAP') {
        this.handlers.onReplayGap?.(payload.message);
        delete this.state.lastSeq[stream];
        saveState(this.state);
        await this.request('system.subscribe', { stream });
        return;
      }
      throw err;
    }
  }

  /**
   * Subscribes to `stream` starting from live events only (no replay).
   * Used for `thread:<id>` chats so window reload shows saved SQLite messages (F-34).
   */
  async subscribeFresh(stream: string): Promise<void> {
    delete this.state.lastSeq[stream];
    saveState(this.state);
    await this.request('system.subscribe', { stream });
  }

  private rejectAllPending(code: AppErrorPayload['code'], message: string): void {
    for (const [id, call] of this.pending) {
      call.reject({ code, message, retryable: code === 'CORE_RESTARTED' });
      this.pending.delete(id);
    }
  }

  private handleMessage(raw: unknown): void {
    if (!raw || typeof raw !== 'object') {
      return;
    }
    const msg = raw as ProtocolMessage;

    if (msg.kind === 'hello' && msg.coreInstanceId) {
      const restarted =
        this.state.coreInstanceId !== null && this.state.coreInstanceId !== msg.coreInstanceId;
      if (restarted) {
        this.rejectAllPending('CORE_RESTARTED', 'Core restarted with a new instance ID');
        this.state.lastSeq = {};
      }
      this.state.coreInstanceId = msg.coreInstanceId;
      this.coreInstanceId = msg.coreInstanceId;
      saveState(this.state);
      this.handlers.onReady?.({ coreInstanceId: msg.coreInstanceId, restarted });
      return;
    }

    if (msg.kind === 'response') {
      const call = this.pending.get(msg.id);
      if (!call) {
        return;
      }
      this.pending.delete(msg.id);
      if (msg.ok) {
        call.resolve(msg.result);
      } else {
        call.reject(msg.error);
      }
      return;
    }

    if (msg.kind === 'event') {
      const last = this.state.lastSeq[msg.stream] ?? 0;
      if (msg.seq <= last) {
        // Deduplicate already-seen events during replay.
        return;
      }
      this.state.lastSeq[msg.stream] = msg.seq;
      saveState(this.state);
      this.handlers.onEvent?.(msg);
    }
  }
}
