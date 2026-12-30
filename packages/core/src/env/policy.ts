import type { EnvironmentKind } from './types.js';

export type PolicyTaskKind = 'small_edit' | 'ide' | 'agent';

export interface PolicyInput {
  readonly taskKind: PolicyTaskKind;
  readonly isGitRepo: boolean;
  readonly trusted: boolean;
  readonly unattended?: boolean | undefined;
  readonly override?: EnvironmentKind | undefined;
  readonly dockerAvailable: boolean;
}

export interface PolicyDecision {
  readonly kind: EnvironmentKind;
  readonly available: boolean;
  readonly requiresConfirmation: boolean;
  readonly fallbackKind?: EnvironmentKind | undefined;
  readonly reason: string;
  readonly warning?: string | undefined;
}

/**
 * Execution environment policy engine (`M13-B`, WP-16).
 * - Small edits / IDE tasks → `direct`
 * - Agent runs in a trusted git project → `worktree`
 * - Agent runs in a trusted non-git project → `direct` (paired with snapshots)
 * - Untrusted or unattended runs → `docker`
 * - If Docker is missing for an untrusted/unattended run, asks explicitly and states plainly
 *   that a git worktree is NOT a security sandbox (Condition #13).
 */
export function selectEnvironmentPolicy(input: PolicyInput): PolicyDecision {
  const isUntrustedOrUnattended = !input.trusted || Boolean(input.unattended);

  let chosen: EnvironmentKind;
  let reason: string;

  if (input.override) {
    // Untrusted/unattended override downgrading below Docker requires confirmation.
    if (isUntrustedOrUnattended && input.override !== 'docker') {
      return {
        kind: input.override,
        available: true,
        requiresConfirmation: true,
        reason: 'User override requested a weaker environment for an untrusted/unattended run.',
        warning:
          'A git worktree or Direct folder is NOT a security sandbox — commands can still access files and network on your computer.',
      };
    }
    chosen = input.override;
    reason = `User override selected ${chosen}.`;
  } else if (isUntrustedOrUnattended) {
    chosen = 'docker';
    reason = !input.trusted
      ? 'Untrusted project defaults to Docker isolation.'
      : 'Unattended run defaults to Docker isolation.';
  } else if (input.taskKind === 'agent' && input.isGitRepo) {
    chosen = 'worktree';
    reason = 'Agent run in a trusted git project defaults to an isolated git worktree.';
  } else {
    chosen = 'direct';
    reason =
      input.taskKind === 'agent'
        ? 'Non-git project defaults to Direct with snapshots.'
        : 'Small edits and IDE tasks default to Direct.';
  }

  if (chosen === 'docker' && !input.dockerAvailable) {
    const fallbackKind: EnvironmentKind = input.isGitRepo ? 'worktree' : 'direct';
    return {
      kind: 'docker',
      available: false,
      requiresConfirmation: true,
      fallbackKind,
      reason,
      warning: isUntrustedOrUnattended
        ? 'Docker is not available. A git worktree is NOT a security sandbox — commands can still reach files and network on your computer. Stop, install Docker Desktop, or explicitly approve running without Docker.'
        : 'Docker is not available on this computer. You can use a git worktree instead.',
    };
  }

  return {
    kind: chosen,
    available: true,
    requiresConfirmation: false,
    reason,
  };
}
