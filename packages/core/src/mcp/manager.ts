import { existsSync, readFileSync } from 'node:fs';
import {
  Client,
  SSEClientTransport,
  StreamableHTTPClientTransport,
} from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { backoffDelayMs, type Redactor, type ToolResult } from '@athanga/shared';
import { killTree } from '@athanga/shared/process';
import type { ProjectsLookupRepo } from '../db/repositories.js';
import { resolveInsideRoot } from '../env/files.js';
import type { EventBus } from '../event-bus.js';
import { CoreError } from '../router.js';
import type { ScopeResolver } from '../scopes/resolver.js';
import type { ToolRegistry } from '../tools/registry.js';
import type { Tool } from '../tools/types.js';
import {
  MAX_MCP_STDERR_BYTES,
  MAX_MCP_TOOLS_PER_SERVER,
  buildMcpChildEnv,
  computeServerFingerprint,
  getUnpinnedCommandWarnings,
  parseMcpJson,
  resolveSecretRefs,
  sanitizeMcpDescription,
  sanitizeMcpSchema,
  sanitizeMcpToolName,
  validateMcpRemoteUrl,
} from './config.js';
import type { McpServersRepo } from './repository.js';
import type {
  McpCachedTool,
  McpServerConfig,
  McpServerPublicView,
  McpServerRecord,
  McpServerState,
  McpTransportKind,
} from './types.js';

const MAX_CRASH_RESTARTS = 3;
const DEFAULT_CALL_TIMEOUT_MS = 30_000;

interface ActiveConnection {
  client: Client;
  transport: StdioClientTransport | StreamableHTTPClientTransport | SSEClientTransport;
  pid: number | null;
  stderrBuf: string;
  restarts: number;
  stopping: boolean;
}

export interface McpManagerDeps {
  repo: McpServersRepo;
  projects: ProjectsLookupRepo;
  scopeResolver: ScopeResolver;
  registry: ToolRegistry;
  redactor: Redactor;
  bus: EventBus;
  resolveSecret: (name: string) => Promise<string>;
  getOAuthToken?: ((serverId: string) => Promise<string | null>) | undefined;
  allowLoopbackForTests?: boolean | undefined;
  callTimeoutMs?: number | undefined;
  retryBaseMs?: number | undefined;
  retryMaxMs?: number | undefined;
  waitFn?: ((ms: number) => Promise<void>) | undefined;
}

function defaultWait(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function formatMcpResult(raw: unknown): ToolResult {
  const obj = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const isError = obj['isError'] === true;
  const contentBlocks = Array.isArray(obj['content']) ? obj['content'] : [];
  const textParts: string[] = [];

  for (const block of contentBlocks) {
    if (!block || typeof block !== 'object') continue;
    const b = block as Record<string, unknown>;
    if (b['type'] === 'text' && typeof b['text'] === 'string') {
      textParts.push(b['text']);
    } else if (b['type'] === 'image') {
      textParts.push(`[Non-text MCP image omitted: ${String(b['mimeType'] ?? 'image')}]`);
    } else if (b['type'] === 'audio') {
      textParts.push(`[Non-text MCP audio omitted: ${String(b['mimeType'] ?? 'audio')}]`);
    } else {
      textParts.push(`[Non-text MCP content omitted: ${String(b['type'] ?? 'binary')}]`);
    }
  }

  const combined = textParts.join('\n').trim() || (isError ? 'MCP tool returned an error.' : '');
  if (isError) {
    return {
      ok: false,
      content: `TOOL_FAILED: ${combined}`,
      untrusted: true,
    };
  }
  return { ok: true, content: combined, untrusted: true };
}

/**
 * MCP Client Lifecycle Manager (`M9`, WP-13).
 * Enforces triple gate: server must be **approved** (exact fingerprint) AND **enabled in M11
 * scopes** (default Off) AND each tool call passes **M12 PermissionGuard**.
 * Server `instructions` are NEVER added to the system prompt.
 */
export class McpManager {
  private readonly deps: McpManagerDeps;
  private readonly active = new Map<string, ActiveConnection>();
  private readonly starting = new Map<string, Promise<ActiveConnection>>();
  private readonly callTimeoutMs: number;
  private readonly retryBaseMs: number;
  private readonly retryMaxMs: number;
  private readonly waitFn: (ms: number) => Promise<void>;

  constructor(deps: McpManagerDeps) {
    this.deps = deps;
    this.callTimeoutMs = deps.callTimeoutMs ?? DEFAULT_CALL_TIMEOUT_MS;
    this.retryBaseMs = deps.retryBaseMs ?? 500;
    this.retryMaxMs = deps.retryMaxMs ?? 4_000;
    this.waitFn = deps.waitFn ?? defaultWait;
  }

  toPublicView(record: McpServerRecord): McpServerPublicView {
    const approved =
      record.approvedFingerprint !== null && record.approvedFingerprint === record.fingerprint;
    const warnings = getUnpinnedCommandWarnings(record.transport, record.config);
    return {
      ...record,
      approved,
      approvalLabel: approved ? 'approved' : 'found, not approved',
      warnings,
    };
  }

  list(): McpServerPublicView[] {
    return this.deps.repo.list().map((r) => this.toPublicView(r));
  }

  add(input: {
    name: string;
    source?: string | undefined;
    transport: McpTransportKind;
    config: McpServerConfig;
    allowLoopbackHttp?: boolean | undefined;
  }): McpServerPublicView {
    if (input.transport === 'stdio' && !input.config.command) {
      throw new CoreError('INVALID_PARAMS', 'stdio MCP server requires a command.');
    }
    if ((input.transport === 'http' || input.transport === 'sse') && !input.config.url) {
      throw new CoreError('INVALID_PARAMS', 'Remote MCP server requires a URL.');
    }
    if ((input.transport === 'http' || input.transport === 'sse') && input.config.url) {
      validateMcpRemoteUrl(
        input.config.url,
        Boolean(input.allowLoopbackHttp || this.deps.allowLoopbackForTests),
      );
    }

    const fingerprint = computeServerFingerprint(input.transport, input.config);
    const saved = this.deps.repo.upsert({
      name: input.name,
      source: input.source ?? 'global',
      transport: input.transport,
      config: input.config,
      fingerprint,
      allowLoopbackHttp: input.allowLoopbackHttp,
    });
    this.publishState(saved);
    return this.toPublicView(saved);
  }

  /** Reads `.mcp.json` strictly by `projectId` (never raw path); never auto-starts anything! */
  loadProjectConfig(projectId: string): {
    servers: McpServerPublicView[];
    warnings: string[];
  } {
    const project = this.deps.projects.getById(projectId);
    if (!project) {
      throw new CoreError('NOT_FOUND', `Project not found: ${projectId}`);
    }
    const mcpPath = resolveInsideRoot(project.path, '.mcp.json');
    if (!existsSync(mcpPath)) {
      return { servers: [], warnings: [] };
    }

    let rawJson: unknown;
    try {
      rawJson = JSON.parse(readFileSync(mcpPath, 'utf8'));
    } catch (err) {
      return {
        servers: [],
        warnings: [
          `.mcp.json is invalid JSON (${err instanceof Error ? err.message : String(err)}); ignored.`,
        ],
      };
    }

    const entries = parseMcpJson(rawJson);
    const warnings: string[] = [];
    const added: McpServerPublicView[] = [];
    for (const entry of entries) {
      try {
        const view = this.add({
          name: entry.name,
          source: project.id,
          transport: entry.transport,
          config: entry.config,
        });
        added.push(view);
        warnings.push(...view.warnings);
      } catch (err) {
        warnings.push(
          `Skipped MCP server "${entry.name}": ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
    return { servers: added, warnings };
  }

  approve(id: string, expectedFingerprint: string): McpServerPublicView {
    const updated = this.deps.repo.approve(id, expectedFingerprint);
    this.registerCachedTools(updated);
    this.publishState(updated);
    return this.toPublicView(updated);
  }

  async remove(id: string): Promise<boolean> {
    const existing = this.deps.repo.getById(id);
    await this.stop(id);
    if (existing) {
      for (const cached of existing.cachedTools) {
        this.deps.registry.unregister(cached.sanitizedName);
      }
    }
    return this.deps.repo.delete(id);
  }

  async stopBySource(source: string): Promise<void> {
    const matches = this.deps.repo.list().filter((r) => r.source === source);
    await Promise.allSettled(matches.map((r) => this.stop(r.id)));
  }

  async removeBySource(source: string): Promise<number> {
    const matches = this.deps.repo.list().filter((r) => r.source === source);
    let removed = 0;
    for (const m of matches) {
      if (await this.remove(m.id)) {
        removed += 1;
      }
    }
    return removed;
  }

  private assertApproved(record: McpServerRecord): void {
    if (!record.approvedFingerprint || record.approvedFingerprint !== record.fingerprint) {
      throw new CoreError(
        'PERMISSION_DENIED',
        `MCP server "${record.name}" is not approved (or its command/URL changed). Approve it first.`,
      );
    }
  }

  private appendStderr(id: string, conn: ActiveConnection, chunk: string): void {
    const scrubbed = this.deps.redactor.redactString(chunk);
    conn.stderrBuf += scrubbed;
    if (conn.stderrBuf.length > MAX_MCP_STDERR_BYTES) {
      conn.stderrBuf = conn.stderrBuf.slice(conn.stderrBuf.length - MAX_MCP_STDERR_BYTES);
    }
    this.deps.repo.updateRuntime(id, { stderrTail: conn.stderrBuf });
  }

  private async connectOnce(record: McpServerRecord): Promise<ActiveConnection> {
    this.assertApproved(record);

    const client = new Client({
      name: 'athanga',
      version: '0.1.0',
    });

    let transport: StdioClientTransport | StreamableHTTPClientTransport | SSEClientTransport;
    if (record.transport === 'stdio') {
      const resolvedEnv = await resolveSecretRefs(record.config.env ?? {}, this.deps.resolveSecret);
      const childEnv = buildMcpChildEnv(process.env, resolvedEnv);
      transport = new StdioClientTransport({
        command: record.config.command!,
        args: record.config.args ?? [],
        ...(record.config.cwd ? { cwd: record.config.cwd } : {}),
        env: childEnv,
        stderr: 'pipe',
      });
    } else {
      const allowLoop = record.allowLoopbackHttp || Boolean(this.deps.allowLoopbackForTests);
      const safeUrl = validateMcpRemoteUrl(record.config.url!, allowLoop);
      const resolvedHeaders = await resolveSecretRefs(
        record.config.headers ?? {},
        this.deps.resolveSecret,
      );
      if (this.deps.getOAuthToken) {
        const oauthJson = await this.deps.getOAuthToken(record.id);
        if (oauthJson && !resolvedHeaders['Authorization']) {
          try {
            const parsed = JSON.parse(oauthJson) as { access_token?: string };
            if (parsed.access_token) {
              resolvedHeaders['Authorization'] = `Bearer ${parsed.access_token}`;
            }
          } catch {
            // Treat raw string as bearer token if not JSON.
            resolvedHeaders['Authorization'] = `Bearer ${oauthJson}`;
          }
        }
      }

      if (record.transport === 'sse') {
        transport = new SSEClientTransport(new URL(safeUrl), {
          requestInit: { headers: resolvedHeaders },
        });
      } else {
        transport = new StreamableHTTPClientTransport(new URL(safeUrl), {
          requestInit: { headers: resolvedHeaders },
        });
      }
    }

    const conn: ActiveConnection = {
      client,
      transport,
      pid: null,
      stderrBuf: '',
      restarts: 0,
      stopping: false,
    };

    if (transport instanceof StdioClientTransport && transport.stderr) {
      transport.stderr.on('data', (chunk: Buffer | string) => {
        this.appendStderr(record.id, conn, chunk.toString());
      });
    }

    await client.connect(transport);
    if (transport instanceof StdioClientTransport) {
      conn.pid = transport.pid;
    }

    // Never pass `client.getInstructions()` into the system prompt (Condition #8)!
    const listResult = await client.listTools();
    const rawTools = listResult.tools.slice(0, MAX_MCP_TOOLS_PER_SERVER);
    const cachedTools: McpCachedTool[] = rawTools.map((t) => ({
      rawName: t.name,
      sanitizedName: sanitizeMcpToolName(record.name, t.name),
      description: sanitizeMcpDescription(t.description),
      inputSchema: sanitizeMcpSchema(t.inputSchema),
    }));

    const updated = this.deps.repo.updateRuntime(record.id, {
      state: 'ready',
      cachedTools,
      lastError: null,
    });
    if (updated) {
      this.registerCachedTools(updated);
      this.publishState(updated);
    }

    transport.onclose = () => {
      if (conn.stopping) return;
      void this.handleUnexpectedExit(record.id, conn);
    };

    return conn;
  }

  private async handleUnexpectedExit(serverId: string, conn: ActiveConnection): Promise<void> {
    if (this.active.get(serverId) !== conn || conn.stopping) {
      return;
    }
    this.active.delete(serverId);

    const record = this.deps.repo.getById(serverId);
    if (!record || record.approvedFingerprint !== record.fingerprint) {
      return;
    }

    let attempt = conn.restarts + 1;
    while (attempt <= MAX_CRASH_RESTARTS) {
      const starting = this.deps.repo.updateRuntime(serverId, {
        state: 'starting',
        lastError: `Server crashed; restart attempt ${attempt} of ${MAX_CRASH_RESTARTS}.`,
      });
      if (starting) this.publishState(starting);

      await this.waitFn(backoffDelayMs(attempt, this.retryBaseMs, this.retryMaxMs));
      try {
        const fresh = this.deps.repo.getById(serverId);
        if (!fresh || conn.stopping) return;
        const nextConn = await this.connectOnce(fresh);
        nextConn.restarts = attempt;
        this.active.set(serverId, nextConn);
        return;
      } catch (err) {
        const msg = this.deps.redactor.redactString(
          err instanceof Error ? err.message : String(err),
        );
        this.deps.repo.updateRuntime(serverId, { lastError: msg });
        attempt += 1;
      }
    }

    const failed = this.deps.repo.updateRuntime(serverId, {
      state: 'failed',
      lastError: `Server crashed and exceeded max ${MAX_CRASH_RESTARTS} restart attempts.`,
    });
    if (failed) this.publishState(failed);
  }

  /**
   * Starts a server (or returns its active connection).
   * Enforces approval fingerprint gate before spawning any process!
   */
  async start(serverId: string): Promise<McpServerPublicView> {
    const record = this.deps.repo.getById(serverId);
    if (!record) {
      throw new CoreError('NOT_FOUND', `MCP server not found: ${serverId}`);
    }
    this.assertApproved(record);

    if (this.active.has(serverId)) {
      return this.toPublicView(record);
    }

    const inflight = this.starting.get(serverId);
    if (inflight) {
      await inflight;
      return this.toPublicView(this.deps.repo.getById(serverId) ?? record);
    }

    const startingRec = this.deps.repo.updateRuntime(serverId, {
      state: 'starting',
      lastError: null,
    });
    if (startingRec) this.publishState(startingRec);

    const promise = (async () => {
      try {
        const conn = await this.connectOnce(record);
        this.active.set(serverId, conn);
        return conn;
      } catch (err) {
        const msg = this.deps.redactor.redactString(
          err instanceof Error ? err.message : String(err),
        );
        const isAuth = /\b401\b|\bunauthorized\b|\boauth\b/i.test(msg);
        const nextState: McpServerState = isAuth ? 'needs_login' : 'failed';
        const failed = this.deps.repo.updateRuntime(serverId, {
          state: nextState,
          lastError: msg,
        });
        if (failed) this.publishState(failed);
        throw err;
      } finally {
        this.starting.delete(serverId);
      }
    })();

    this.starting.set(serverId, promise);
    await promise;
    return this.toPublicView(this.deps.repo.getById(serverId) ?? record);
  }

  async stop(serverId: string): Promise<void> {
    const conn = this.active.get(serverId);
    this.active.delete(serverId);
    if (conn) {
      conn.stopping = true;
      try {
        await conn.client.close();
      } catch {
        // Ignore close errors during shutdown.
      }
      if (conn.pid !== null && conn.pid > 0) {
        await killTree(conn.pid);
      }
    }
    const rec = this.deps.repo.getById(serverId);
    if (rec && rec.approvedFingerprint === rec.fingerprint && rec.state !== 'stopped') {
      const stopped = this.deps.repo.updateRuntime(serverId, { state: 'stopped' });
      if (stopped) this.publishState(stopped);
    }
  }

  async stopAll(): Promise<void> {
    const ids = [...this.active.keys()];
    await Promise.allSettled(ids.map((id) => this.stop(id)));
  }

  /** Registers cached MCP tools into `ToolRegistry` (source `'mcp'`, lazy start on call). */
  registerCachedTools(record: McpServerRecord): void {
    const parentPluginId = record.source.startsWith('plugin:')
      ? record.source.slice('plugin:'.length)
      : undefined;
    for (const cached of record.cachedTools) {
      const tool: Tool = {
        name: cached.sanitizedName,
        description: cached.description,
        inputSchema: cached.inputSchema,
        risk: 'network',
        source: 'mcp',
        parentServerId: record.name,
        ...(parentPluginId ? { parentPluginId } : {}),
        run: async (input, ctx): Promise<ToolResult> => {
          const fresh = this.deps.repo.getById(record.id);
          if (!fresh) {
            return {
              ok: false,
              content: `MCP server "${record.name}" was removed.`,
              untrusted: false,
            };
          }
          // Triple gate #1: must remain approved.
          this.assertApproved(fresh);
          // Triple gate #2: scope must be ON (default Off).
          const scope = this.deps.scopeResolver.resolve(
            {
              mode: ctx.mode ?? 'chat',
              projectId: ctx.projectId,
              agentId: ctx.agentId,
              threadId: ctx.threadId,
              agentAllowedTools: ctx.agentAllowedTools,
            },
            [
              {
                name: cached.sanitizedName,
                source: 'mcp',
                risk: 'network',
                parentServerId: record.name,
                ...(parentPluginId ? { parentPluginId } : {}),
              },
            ],
          );
          if (!scope.tools[0]?.enabled) {
            return {
              ok: false,
              content: `MCP tool "${cached.sanitizedName}" is disabled by scope (${scope.tools[0]?.reason ?? 'off'}).`,
              untrusted: false,
            };
          }

          await this.start(record.id);
          const conn = this.active.get(record.id);
          if (!conn) {
            return {
              ok: false,
              content: `MCP server "${record.name}" is not running.`,
              untrusted: false,
            };
          }

          const rawResult = await conn.client.callTool(
            { name: cached.rawName, arguments: input },
            {
              ...(ctx.signal ? { signal: ctx.signal } : {}),
              timeout: this.callTimeoutMs,
            },
          );
          return formatMcpResult(rawResult);
        },
      };
      this.deps.registry.register(tool);
    }
  }

  /** Re-registers cached tools for already-approved servers on startup (never auto-starts!). */
  loadExistingServers(): void {
    for (const rec of this.deps.repo.list()) {
      if (rec.approvedFingerprint === rec.fingerprint && rec.cachedTools.length > 0) {
        this.registerCachedTools(rec);
      }
    }
  }

  /** Helper used in tests to inspect active connection count. */
  getActiveConnectionCount(): number {
    return this.active.size;
  }

  /** Helper used in tests to simulate a server crash. */
  simulateTransportClose(serverId: string): void {
    const conn = this.active.get(serverId);
    if (conn) {
      void this.handleUnexpectedExit(serverId, conn);
    }
  }

  private publishState(record: McpServerRecord): void {
    this.deps.bus.publish('mcp', 'state', { server: this.toPublicView(record) });
  }
}
