import { z } from 'zod';
import type { ProjectsLookupRepo } from '../db/repositories.js';
import type { EventBus } from '../event-bus.js';
import { CoreError, defineMethod, type Router } from '../router.js';
import type { Service } from '../service.js';

export const projectsListMethod = defineMethod('projects.list', {
  params: z.strictObject({}),
  result: z.strictObject({
    projects: z.array(
      z.strictObject({
        id: z.string(),
        name: z.string(),
        path: z.string(),
        trust: z.enum(['untrusted', 'trusted']),
      }),
    ),
  }),
});

/**
 * Minimal read-only `projects.list` RPC service (owner `M22`, added in WP-15 for Scopes).
 * M22 (`WP-28` Workspace and transfer) will extend this namespace with full CRUD and trust flows.
 */
export class ProjectsReadService implements Service {
  readonly name = 'projects';
  private repo: ProjectsLookupRepo | null = null;

  attach(repo: ProjectsLookupRepo): void {
    this.repo = repo;
  }

  register(router: Router, _bus: EventBus): void {
    router.register(projectsListMethod, 'M22', () => {
      if (!this.repo) {
        throw new CoreError('ENV_UNAVAILABLE', 'Projects service is not initialized yet');
      }
      return { projects: this.repo.list() };
    });
  }

  async stop(): Promise<void> {
    this.repo = null;
  }
}
