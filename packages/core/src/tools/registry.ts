import type { Redactor } from '@athanga/shared';
import { Ajv, type ValidateFunction } from 'ajv';
import type { PermissionGuard } from '../permissions/guard.js';
import type { RiskTier } from '../permissions/types.js';
import type {
  ScopeCheckFn,
  Tool,
  ToolApprovalHook,
  ToolContext,
  ToolRegistryInfo,
  ToolResult,
} from './types.js';

export const DEFAULT_TOOL_OUTPUT_MAX_CHARS = 16_000;
const TRIM_HEAD_CHARS = 9_000;
const TRIM_TAIL_CHARS = 6_000;
const DEFAULT_TOOL_TIMEOUT_MS = 60_000;

export function trimToolOutput(
  text: string,
  maxChars = DEFAULT_TOOL_OUTPUT_MAX_CHARS,
): { text: string; truncated: boolean } {
  if (text.length <= maxChars) {
    return { text, truncated: false };
  }
  const head = Math.min(TRIM_HEAD_CHARS, Math.floor(maxChars * 0.56));
  const tail = Math.min(TRIM_TAIL_CHARS, Math.max(0, maxChars - head - 120));
  const omitted = Math.max(0, text.length - head - tail);
  return {
    text: `${text.slice(0, head)}\n[...output trimmed: omitted ${omitted} chars (limit ${maxChars})...]\n${text.slice(text.length - tail)}`,
    truncated: true,
  };
}

export interface ToolRegistryOptions {
  readonly guard: PermissionGuard;
  readonly redactor: Redactor;
  readonly scopeCheck?: ScopeCheckFn | undefined;
  readonly approvalHook?: ToolApprovalHook | undefined;
  readonly maxOutputChars?: number | undefined;
  readonly timeoutMs?: number | undefined;
}

/**
 * Single tool registry & execution pipeline (`M8`, WP-11).
 * Pipeline order:
 *   1. Enabled & M11 scope check (stub until WP-12)
 *   2. AJV JSON Schema input validation (F-17)
 *   3. M12 PermissionGuard check (+ optional approval wait)
 *   4. Execute with timeout & AbortSignal
 *   5. Redact secrets (F-05) & trim oversized output (16,000 chars head+tail)
 *   6. Propagate `tainted = true` when result is `untrusted` (F-18)
 */
export class ToolRegistry {
  private readonly tools = new Map<string, Tool>();
  private readonly disabledTools = new Set<string>();
  private readonly validators = new Map<string, ValidateFunction>();
  private readonly ajv = new Ajv({ allErrors: true, strict: false });

  private readonly guard: PermissionGuard;
  private readonly redactor: Redactor;
  private scopeCheck: ScopeCheckFn;
  private readonly approvalHook: ToolApprovalHook | undefined;
  private readonly maxOutputChars: number;
  private readonly timeoutMs: number;

  constructor(options: ToolRegistryOptions) {
    this.guard = options.guard;
    this.redactor = options.redactor;
    this.scopeCheck = options.scopeCheck ?? (() => ({ allowed: true }));
    this.approvalHook = options.approvalHook;
    this.maxOutputChars = options.maxOutputChars ?? DEFAULT_TOOL_OUTPUT_MAX_CHARS;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TOOL_TIMEOUT_MS;
  }

  /** Replaces the M11 scope resolver hook (used in WP-12). */
  setScopeChecker(fn: ScopeCheckFn): void {
    this.scopeCheck = fn;
  }

  register(tool: Tool): void {
    this.tools.set(tool.name, tool);
    this.validators.set(tool.name, this.ajv.compile(tool.inputSchema));
  }

  unregister(name: string): boolean {
    this.validators.delete(name);
    this.disabledTools.delete(name);
    return this.tools.delete(name);
  }

  get(name: string): Tool | undefined {
    return this.tools.get(name);
  }

  list(source?: Tool['source']): ToolRegistryInfo[] {
    const out: ToolRegistryInfo[] = [];
    for (const tool of this.tools.values()) {
      if (source && tool.source !== source) {
        continue;
      }
      out.push({
        name: tool.name,
        description: tool.description,
        inputSchema: tool.inputSchema,
        risk: tool.risk,
        source: tool.source,
        enabled: !this.disabledTools.has(tool.name),
      });
    }
    return out.sort((a, b) => a.name.localeCompare(b.name));
  }

  setEnabled(name: string, enabled: boolean): boolean {
    if (!this.tools.has(name)) {
      return false;
    }
    if (enabled) {
      this.disabledTools.delete(name);
    } else {
      this.disabledTools.add(name);
    }
    return true;
  }

  /** Invokes a tool through the mandatory pipeline; always returns a readable `ToolResult`. */
  async invoke(name: string, rawInput: unknown, ctx: ToolContext): Promise<ToolResult> {
    const tool = this.tools.get(name);
    if (!tool) {
      return { ok: false, content: `Unknown tool: ${name}`, untrusted: false };
    }
    if (this.disabledTools.has(name)) {
      return { ok: false, content: `Tool "${name}" is currently disabled.`, untrusted: false };
    }

    // 1. Scope check (M11 stub, replaced in WP-12).
    const scope = this.scopeCheck(tool, ctx);
    if (!scope.allowed) {
      return {
        ok: false,
        content: `Tool "${name}" is not allowed in this scope: ${scope.reason ?? 'disabled'}.`,
        untrusted: false,
      };
    }

    // 2. AJV JSON Schema validation (F-17).
    const validate = this.validators.get(name);
    if (validate && !validate(rawInput)) {
      const detail = this.ajv.errorsText(validate.errors, { separator: '; ' });
      return {
        ok: false,
        content: `Invalid input for ${name}: ${detail}`,
        untrusted: false,
      };
    }
    const input = (rawInput && typeof rawInput === 'object' ? rawInput : {}) as Record<
      string,
      unknown
    >;

    // 3. M12 PermissionGuard check.
    const defaultTier: RiskTier =
      tool.source === 'mcp' ? 'mcp' : tool.source === 'plugin' ? 'plugin' : tool.risk;
    const classified = tool.classifyGuard
      ? tool.classifyGuard(input, ctx)
      : { riskTier: defaultTier, target: summarizeTarget(input) };

    const decision = this.guard.check({
      toolName: tool.name,
      riskTier: classified.riskTier,
      target: classified.target,
      inputSummary: `${tool.name}: ${classified.target}`,
      projectId: ctx.projectId,
      runId: ctx.runId ?? null,
      env: ctx.envKind ?? (ctx.env.kind === 'docker' ? 'docker' : 'direct'),
      targetOutsideProject: classified.targetOutsideProject,
      tainted: ctx.tainted,
    });

    if (decision.decision === 'deny') {
      return {
        ok: false,
        content: `Permission denied for ${tool.name}: ${decision.reason}`,
        untrusted: false,
      };
    }

    if (decision.decision === 'ask') {
      if (!this.approvalHook) {
        return {
          ok: false,
          content: `Approval required for ${tool.name} (${classified.target}): ${decision.reason}`,
          untrusted: false,
        };
      }
      const answer = await this.approvalHook.requestApproval({
        projectId: ctx.projectId,
        runId: ctx.runId ?? null,
        toolName: tool.name,
        riskTier: decision.effectiveRiskTier,
        target: classified.target,
        inputSummary: `${tool.name}: ${classified.target}`,
        rulePattern: decision.suggestedPattern,
        signal: ctx.signal,
      });
      if (answer === 'deny') {
        return {
          ok: false,
          content: `User denied ${tool.name} (${classified.target}).`,
          untrusted: false,
        };
      }
    }

    // 4. Execute with timeout & AbortSignal.
    const timeoutController = new AbortController();
    const timer = setTimeout(() => timeoutController.abort(), this.timeoutMs);
    const onParentAbort = () => timeoutController.abort();
    ctx.signal?.addEventListener('abort', onParentAbort, { once: true });

    let result: ToolResult;
    try {
      result = await tool.run(input, { ...ctx, signal: timeoutController.signal });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const code =
        err && typeof err === 'object' && 'code' in err
          ? String((err as { code?: unknown }).code)
          : undefined;
      result = {
        ok: false,
        content: code ? `${code}: ${msg}` : msg,
        untrusted: false,
      };
    } finally {
      clearTimeout(timer);
      ctx.signal?.removeEventListener('abort', onParentAbort);
    }

    // 5. Redact secrets (F-05) & trim output at maxOutputChars (16,000 default).
    const redacted = this.redactor.redactString(result.content);
    const trimmed = trimToolOutput(redacted, this.maxOutputChars);

    // 6. Taint propagation (F-18): any untrusted result taints the context.
    if (result.untrusted) {
      ctx.tainted = true;
    }

    return {
      ok: result.ok,
      content: trimmed.text,
      untrusted: result.untrusted,
      ...(trimmed.truncated || result.truncated ? { truncated: true } : {}),
    };
  }
}

function summarizeTarget(input: Record<string, unknown>): string {
  for (const key of ['path', 'file_path', 'command', 'url', 'pattern']) {
    if (typeof input[key] === 'string' && input[key].length > 0) {
      return input[key];
    }
  }
  return JSON.stringify(input).slice(0, 120);
}
