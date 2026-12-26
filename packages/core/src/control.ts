import { controlMessageSchema, newId, type ControlMessage } from '@athanga/shared';

export interface ControlPort {
  send(msg: ControlMessage): void;
  onMessage(cb: (raw: unknown) => void): void;
}

export interface ControlChannelHandlers {
  onPaths: (paths: { dataDir: string; logsDir: string }) => void | Promise<void>;
  onShutdown: () => void | Promise<void>;
  getActiveRunsCount: () => number;
  onFolderGrant?: ((path: string) => void) | undefined;
}

export interface ControlChannelOptions {
  readonly port: ControlPort;
  readonly handlers: ControlChannelHandlers;
  readonly requestTimeoutMs?: number | undefined;
}

interface PendingCrypto {
  resolve: (value: string) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

const DEFAULT_TIMEOUT_MS = 10_000;

/**
 * Core-side client for the private Main <-> Core control channel (F-01).
 * Never exposed to the renderer.
 */
export class ControlChannel {
  private readonly port: ControlPort;
  private readonly handlers: ControlChannelHandlers;
  private readonly requestTimeoutMs: number;
  private readonly grantedFolders = new Set<string>();
  private readonly pendingCrypto = new Map<string, PendingCrypto>();

  constructor(options: ControlChannelOptions) {
    this.port = options.port;
    this.handlers = options.handlers;
    this.requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_TIMEOUT_MS;

    this.port.onMessage((raw) => {
      void this.handleIncoming(raw);
    });
  }

  /** Reports that Core finished initializing and is ready to handle requests. */
  sendReady(): void {
    this.port.send({ kind: 'ready' });
  }

  /** Returns whether Main has granted access to the exact folder path (F-02). */
  hasFolderGrant(folderPath: string): boolean {
    return this.grantedFolders.has(folderPath);
  }

  /** Lists granted folder paths (read-only snapshot). */
  getGrantedFolders(): readonly string[] {
    return Array.from(this.grantedFolders);
  }

  /** Requests Main (`safeStorage`) to encrypt a secret string. */
  encrypt(plaintext: string): Promise<string> {
    const id = newId();
    return this.sendCryptoRequest(id, { kind: 'encrypt', id, plaintext });
  }

  /** Requests Main (`safeStorage`) to decrypt a previously encrypted secret string. */
  decrypt(ciphertext: string): Promise<string> {
    const id = newId();
    return this.sendCryptoRequest(id, { kind: 'decrypt', id, ciphertext });
  }

  /** Requests Main to open a validated `https://` URL in the system browser. */
  openExternal(url: string): void {
    this.port.send({ kind: 'openExternal', id: newId(), url });
  }

  /** Rejects any outstanding control requests on shutdown. */
  dispose(): void {
    for (const [id, pending] of this.pendingCrypto) {
      clearTimeout(pending.timer);
      pending.reject(new Error('Control channel closed'));
      this.pendingCrypto.delete(id);
    }
  }

  private sendCryptoRequest(id: string, msg: ControlMessage): Promise<string> {
    return new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingCrypto.delete(id);
        reject(new Error(`Control request ${msg.kind} timed out`));
      }, this.requestTimeoutMs);

      this.pendingCrypto.set(id, { resolve, reject, timer });
      this.port.send(msg);
    });
  }

  private async handleIncoming(raw: unknown): Promise<void> {
    const parsed = controlMessageSchema.safeParse(raw);
    if (!parsed.success) {
      return;
    }

    const msg = parsed.data;
    switch (msg.kind) {
      case 'paths':
        await this.handlers.onPaths({ dataDir: msg.dataDir, logsDir: msg.logsDir });
        break;
      case 'folderGrant':
        this.grantedFolders.add(msg.path);
        this.handlers.onFolderGrant?.(msg.path);
        break;
      case 'activeRuns':
        this.port.send({
          kind: 'activeRunsResult',
          id: msg.id,
          count: this.handlers.getActiveRunsCount(),
        });
        break;
      case 'cryptoResult': {
        const pending = this.pendingCrypto.get(msg.id);
        if (!pending) {
          break;
        }
        clearTimeout(pending.timer);
        this.pendingCrypto.delete(msg.id);
        if (msg.ok && msg.value !== undefined) {
          pending.resolve(msg.value);
        } else {
          pending.reject(new Error(msg.error ?? 'Control crypto operation failed'));
        }
        break;
      }
      case 'shutdown':
        await this.handlers.onShutdown();
        break;
      default:
        break;
    }
  }
}
