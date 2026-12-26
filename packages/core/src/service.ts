import type { EventBus } from './event-bus.js';
import type { Router } from './router.js';

/** Plugin contract implemented by every Core module service. */
export interface Service {
  readonly name: string;
  register(router: Router, bus: EventBus): void;
  stop(): Promise<void>;
}
