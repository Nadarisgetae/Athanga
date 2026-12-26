import {
  METHOD_NAMESPACES,
  PROTOCOL_VERSION,
  protocolMessageSchema,
  type AppErrorPayload,
  type ErrorCode,
  type MethodNamespace,
} from '@athanga/shared';
import type { z } from 'zod';
import type { Logger } from './logger.js';
import type { Transport } from './transport.js';

/** Structured application error whose safe code and message may cross IPC. */
export class CoreError extends Error {
  readonly code: ErrorCode;
  readonly retryable: boolean;

  constructor(code: ErrorCode, message: string, retryable = false) {
    super(message);
    this.name = 'CoreError';
    this.code = code;
    this.retryable = retryable;
  }

  toPayload(): AppErrorPayload {
    return {
      code: this.code,
      message: this.message,
      retryable: this.retryable,
    };
  }
}

export interface MethodDefinition<
  TName extends string,
  TParams extends z.ZodTypeAny,
  TResult extends z.ZodTypeAny,
> {
  readonly name: TName;
  readonly params: TParams;
  readonly result: TResult;
}

/** Declares an RPC method once so Core handlers and clients share exact types. */
export function defineMethod<
  TName extends string,
  TParams extends z.ZodTypeAny,
  TResult extends z.ZodTypeAny,
>(
  name: TName,
  schemas: { params: TParams; result: TResult },
): MethodDefinition<TName, TParams, TResult> {
  return { name, params: schemas.params, result: schemas.result };
}

export interface HandlerContext {
  readonly requestId: string;
  readonly signal: AbortSignal;
  readonly transport: Transport;
}

export type MethodHandler<TParams, TResult> = (
  params: TParams,
  ctx: HandlerContext,
) => Promise<TResult> | TResult;

interface RegisteredMethod {
  readonly name: string;
  readonly owner: string;
  readonly params: z.ZodTypeAny;
  readonly result: z.ZodTypeAny;
  readonly handler: (params: unknown, ctx: HandlerContext) => Promise<unknown>;
}

export interface RouterOptions {
  readonly coreInstanceId: string;
  readonly logger: Logger;
  /** Validate outgoing results against Zod schemas (true in dev and tests). */
  readonly validateOutput?: boolean | undefined;
}

const NIL_UUID = '00000000-0000-0000-0000-000000000000';

/**
 * Typed RPC router with namespace ownership enforcement (F-25),
 * `hello` protocol check + `coreInstanceId` (CR-005), and `cancel(id)` AbortSignals.
 */
export class Router {
  private readonly coreInstanceId: string;
  private readonly logger: Logger;
  private readonly validateOutput: boolean;
  private readonly methods = new Map<string, RegisteredMethod>();
  private readonly namespaceOwners = new Map<string, string>();
  private readonly activeRequests = new Map<string, AbortController>();

  constructor(options: RouterOptions) {
    this.coreInstanceId = options.coreInstanceId;
    this.logger = options.logger;
    this.validateOutput = options.validateOutput ?? process.env['NODE_ENV'] !== 'production';
  }

  /** Registers a method and rejects duplicate methods or mismatched namespace owners. */
  register<TName extends string, TParams extends z.ZodTypeAny, TResult extends z.ZodTypeAny>(
    def: MethodDefinition<TName, TParams, TResult>,
    ownerModule: string,
    handler: MethodHandler<z.infer<TParams>, z.infer<TResult>>,
  ): void {
    const dot = def.name.indexOf('.');
    if (dot <= 0) {
      throw new Error(`Method name must follow namespace.verb format: ${def.name}`);
    }
    const namespace = def.name.slice(0, dot);
    const expectedOwner = (METHOD_NAMESPACES as Record<string, string>)[namespace];
    if (!expectedOwner) {
      throw new Error(`Unregistered method namespace "${namespace}" for ${def.name}`);
    }
    if (expectedOwner !== ownerModule) {
      throw new Error(
        `Namespace "${namespace}" is owned by ${expectedOwner}, cannot register from ${ownerModule}`,
      );
    }
    const existingOwner = this.namespaceOwners.get(namespace);
    if (existingOwner && existingOwner !== ownerModule) {
      throw new Error(`Duplicate namespace owner for "${namespace}"`);
    }
    if (this.methods.has(def.name)) {
      throw new Error(`Duplicate RPC method registration: ${def.name}`);
    }

    this.namespaceOwners.set(namespace as MethodNamespace, ownerModule);
    this.methods.set(def.name, {
      name: def.name,
      owner: ownerModule,
      params: def.params,
      result: def.result,
      handler: async (params, ctx) => handler(params as z.infer<TParams>, ctx),
    });
  }

  /** Cancels an active request/stream by its UUID. */
  cancel(id: string): boolean {
    const controller = this.activeRequests.get(id);
    if (!controller) {
      return false;
    }
    controller.abort();
    return true;
  }

  /** Aborts all active requests (used during graceful Core shutdown). */
  abortAll(): void {
    for (const controller of this.activeRequests.values()) {
      controller.abort();
    }
    this.activeRequests.clear();
  }

  /** Handles one raw incoming message from a client transport. */
  async handleMessage(transport: Transport, raw: unknown): Promise<void> {
    const parsed = protocolMessageSchema.safeParse(raw);
    if (!parsed.success) {
      this.logger.warn('Rejected malformed protocol message');
      return;
    }

    const msg = parsed.data;
    switch (msg.kind) {
      case 'hello': {
        if (msg.protocolVersion !== PROTOCOL_VERSION) {
          transport.send({
            kind: 'response',
            id: NIL_UUID,
            ok: false,
            error: {
              code: 'PROTOCOL_MISMATCH',
              message: `Expected protocol version ${PROTOCOL_VERSION}, got ${msg.protocolVersion}`,
              retryable: false,
            },
          });
          return;
        }
        transport.send({
          kind: 'hello',
          protocolVersion: PROTOCOL_VERSION,
          coreInstanceId: this.coreInstanceId,
        });
        return;
      }

      case 'cancel': {
        this.cancel(msg.id);
        return;
      }

      case 'request': {
        await this.dispatchRequest(transport, msg.id, msg.method, msg.params);
        return;
      }

      case 'response':
      case 'event':
        return;
    }
  }

  private async dispatchRequest(
    transport: Transport,
    id: string,
    methodName: string,
    rawParams: unknown,
  ): Promise<void> {
    const entry = this.methods.get(methodName);
    if (!entry) {
      transport.send({
        kind: 'response',
        id,
        ok: false,
        error: {
          code: 'NOT_FOUND',
          message: `Unknown method: ${methodName}`,
          retryable: false,
        },
      });
      return;
    }

    const validParams = entry.params.safeParse(rawParams);
    if (!validParams.success) {
      transport.send({
        kind: 'response',
        id,
        ok: false,
        error: {
          code: 'INVALID_PARAMS',
          message: `Invalid params for ${methodName}`,
          retryable: false,
        },
      });
      return;
    }

    const controller = new AbortController();
    this.activeRequests.set(id, controller);

    try {
      const result = await entry.handler(validParams.data, {
        requestId: id,
        signal: controller.signal,
        transport,
      });

      if (this.validateOutput) {
        const validResult = entry.result.safeParse(result);
        if (!validResult.success) {
          this.logger.error(`Invalid output returned by ${methodName}`, {
            method: methodName,
          });
          throw new CoreError('TOOL_FAILED', `Internal output validation failed for ${methodName}`);
        }
      }

      transport.send({
        kind: 'response',
        id,
        ok: true,
        result,
      });
    } catch (err) {
      if (err instanceof CoreError) {
        transport.send({
          kind: 'response',
          id,
          ok: false,
          error: err.toPayload(),
        });
        return;
      }
      if (err instanceof Error && err.name === 'AbortError') {
        transport.send({
          kind: 'response',
          id,
          ok: false,
          error: {
            code: 'CANCELLED',
            message: 'Request cancelled',
            retryable: false,
          },
        });
        return;
      }
      // Keep stack traces strictly inside Core logs.
      this.logger.error(`Unhandled error in ${methodName}`, {
        method: methodName,
        error: err instanceof Error ? err : String(err),
      });
      transport.send({
        kind: 'response',
        id,
        ok: false,
        error: {
          code: 'TOOL_FAILED',
          message: 'Internal error',
          retryable: false,
        },
      });
    } finally {
      this.activeRequests.delete(id);
    }
  }
}
