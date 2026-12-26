import { streamNameSchema } from '@athanga/shared';
import { z } from 'zod';
import type { EventBus } from '../event-bus.js';
import { CoreError, defineMethod, type Router } from '../router.js';
import type { Service } from '../service.js';

export const systemPingMethod = defineMethod('system.ping', {
  params: z.strictObject({ text: z.string() }),
  result: z.strictObject({
    text: z.string(),
    uptimeMs: z.number().nonnegative(),
    coreInstanceId: z.string(),
  }),
});

export const systemCountdownMethod = defineMethod('system.countdown', {
  params: z.strictObject({
    from: z.number().int().min(1).max(60),
    intervalMs: z.number().int().min(10).max(5_000).optional(),
  }),
  result: z.strictObject({
    stream: z.literal('system'),
    requestId: z.string(),
  }),
});

export const systemSubscribeMethod = defineMethod('system.subscribe', {
  params: z.strictObject({
    stream: streamNameSchema,
    afterSeq: z.number().int().nonnegative().optional(),
  }),
  result: z.strictObject({
    stream: z.string(),
    latestSeq: z.number().int().nonnegative(),
    replayedCount: z.number().int().nonnegative(),
  }),
});

/** Built-in Core system service providing `ping`, cancellable `countdown`, and `subscribe` replay. */
export class SystemService implements Service {
  readonly name = 'system';
  private readonly coreInstanceId: string;
  private readonly startedAtMs: number;
  private readonly activeJobs = new Map<string, AbortController>();

  constructor(coreInstanceId: string, startedAtMs = Date.now()) {
    this.coreInstanceId = coreInstanceId;
    this.startedAtMs = startedAtMs;
  }

  getActiveJobCount(): number {
    return this.activeJobs.size;
  }

  register(router: Router, bus: EventBus): void {
    router.register(systemPingMethod, 'M2', (params) => ({
      text: params.text,
      uptimeMs: Math.max(0, Date.now() - this.startedAtMs),
      coreInstanceId: this.coreInstanceId,
    }));

    router.register(systemSubscribeMethod, 'M2', (params, ctx) => {
      const res = bus.subscribe(ctx.transport, params.stream, params.afterSeq);
      if (!res.ok) {
        throw new CoreError(
          'REPLAY_GAP',
          `Missed events before seq ${res.earliestSeq} on stream "${res.stream}"`,
        );
      }
      return {
        stream: res.stream,
        latestSeq: res.latestSeq,
        replayedCount: res.replayedCount,
      };
    });

    router.register(systemCountdownMethod, 'M2', (params, ctx) => {
      const intervalMs = params.intervalMs ?? 250;
      const jobController = new AbortController();
      this.activeJobs.set(ctx.requestId, jobController);

      // Explicit cancel(id) aborts the countdown; transport close never does.
      this.runCountdown(bus, ctx.requestId, params.from, intervalMs, jobController.signal);
      return {
        stream: 'system' as const,
        requestId: ctx.requestId,
      };
    });
  }

  /** Cancels a running countdown job by its request UUID. */
  cancelJob(requestId: string): boolean {
    const controller = this.activeJobs.get(requestId);
    if (!controller) {
      return false;
    }
    controller.abort();
    return true;
  }

  async stop(): Promise<void> {
    for (const controller of this.activeJobs.values()) {
      controller.abort();
    }
    this.activeJobs.clear();
  }

  private runCountdown(
    bus: EventBus,
    requestId: string,
    from: number,
    intervalMs: number,
    signal: AbortSignal,
  ): void {
    let current = from;
    let settled = false;
    let timer: NodeJS.Timeout | undefined;

    const finish = (type: 'done' | 'cancelled', value: number) => {
      if (settled) {
        return;
      }
      settled = true;
      if (timer) {
        clearTimeout(timer);
        timer = undefined;
      }
      signal.removeEventListener('abort', onAbort);
      this.activeJobs.delete(requestId);
      bus.publish('system', type, { requestId, value });
    };

    const onAbort = () => finish('cancelled', current);
    signal.addEventListener('abort', onAbort, { once: true });

    const step = () => {
      if (settled) {
        return;
      }
      if (signal.aborted) {
        finish('cancelled', current);
        return;
      }
      bus.publish('system', 'tick', { requestId, value: current });
      if (current <= 1) {
        finish('done', 0);
        return;
      }
      current -= 1;
      timer = setTimeout(step, intervalMs);
    };

    step();
  }
}
