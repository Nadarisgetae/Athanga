import type { ToolDefinition, ToolResult, ToolRisk, ToolSource } from '@athanga/shared';
import type { Environment } from '../env/types.js';
import type { ExecutionEnvKind, RiskTier } from '../permissions/types.js';

export interface TodoItem {
  id: string;
  content: string;
  status: 'pending' | 'in_progress' | 'completed';
}

export interface ToolOutputChunk {
  stream: 'stdout' | 'stderr';
  chunk: string;
}

/**
 * Tracks SHA-256 content hashes of files read in the current context so `Edit` and overwriting
 * `Write` reject stale/unread modifications.
 */
export class ReadTracker {
  private readonly hashes = new Map<string, string>();

  record(absPath: string, sha256: string): void {
    this.hashes.set(this.norm(absPath), sha256);
  }

  get(absPath: string): string | undefined {
    return this.hashes.get(this.norm(absPath));
  }

  has(absPath: string): boolean {
    return this.hashes.has(this.norm(absPath));
  }

  private norm(p: string): string {
    return process.platform === 'win32' ? p.toLowerCase() : p;
  }
}

export interface ToolContext {
  readonly mode?: 'chat' | 'ide' | 'agent' | undefined;
  readonly projectId: string | null;
  readonly agentId?: string | null | undefined;
  readonly threadId?: string | null | undefined;
  /** Optional agent `tools` allow-list; can only narrow, never widen (F-22). */
  readonly agentAllowedTools?: readonly string[] | null | undefined;
  readonly runId?: string | null | undefined;
  readonly env: Environment;
  readonly envKind?: ExecutionEnvKind | undefined;
  readonly signal?: AbortSignal | undefined;
  readonly readTracker: ReadTracker;
  readonly todos: TodoItem[];
  /** Mutated to `true` once any tool returns `untrusted: true` (taint rule F-18). */
  tainted: boolean;
  readonly onOutput?: ((chunk: ToolOutputChunk) => void) | undefined;
}

export interface Tool extends ToolDefinition {
  /** Optional parent MCP server ID for scope inheritance (plugin < server < tool). */
  readonly parentServerId?: string | undefined;
  /** Optional parent plugin ID for scope inheritance (plugin < server < tool). */
  readonly parentPluginId?: string | undefined;
  /** Optional dynamic guard classification (e.g. `Git` read vs commit, secret files). */
  classifyGuard?(
    input: Record<string, unknown>,
    ctx: ToolContext,
  ): { riskTier: RiskTier; target: string; targetOutsideProject?: boolean | undefined };
  run(input: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult>;
}

export interface ScopeCheckResult {
  allowed: boolean;
  reason?: string | undefined;
}

/** Hook replaced by M11 Scope Resolver in WP-12. */
export type ScopeCheckFn = (tool: Tool, ctx: ToolContext) => ScopeCheckResult;

export interface ToolApprovalHook {
  requestApproval(info: {
    projectId: string | null;
    runId: string | null;
    toolName: string;
    riskTier: RiskTier;
    target: string;
    inputSummary: string;
    rulePattern: string;
    signal?: AbortSignal | undefined;
  }): Promise<'allow_once' | 'allow_always' | 'deny'>;
}

export type ToolRegistryInfo = ToolDefinition & { enabled: boolean };

export type { ToolDefinition, ToolResult, ToolRisk, ToolSource };
