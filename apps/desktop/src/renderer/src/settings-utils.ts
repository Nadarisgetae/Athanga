/**
 * Pure UI helpers for WP-15 (`ExtensionsPanel`, `ScopesPanel`, `PermissionsPanel`).
 * Kept React-free so unit tests cover URL masking, plain-text clamping, status lines,
 * exact removal messages, single-row event patching, and matrix grouping.
 */

export const TEXT_CAPS = {
  name: 80,
  description: 240,
  error: 400,
  stderr: 2_000,
} as const;

export function clampPlainText(value: string | null | undefined, maxLen: number): string {
  if (!value) {
    return '';
  }
  const clean = value.replace(/\r\n/g, '\n');
  if (clean.length <= maxLen) {
    return clean;
  }
  return `${clean.slice(0, Math.max(0, maxLen - 14))}… [truncated]`;
}

/**
 * Masks query-parameter values and userinfo in remote MCP server URLs (WP-15 Condition #6).
 * Preserves origin and pathname so the user still sees where the server points.
 */
export function maskRemoteUrl(rawUrl: string | null | undefined): string {
  if (!rawUrl) {
    return '';
  }
  try {
    const u = new URL(rawUrl);
    if (u.username || u.password) {
      u.username = u.username ? '***' : '';
      u.password = u.password ? '***' : '';
    }
    const keys = [...u.searchParams.keys()];
    for (const k of new Set(keys)) {
      u.searchParams.set(k, '***');
    }
    return u.toString();
  } catch {
    const qIdx = rawUrl.indexOf('?');
    if (qIdx !== -1) {
      return `${rawUrl.slice(0, qIdx)}?***`;
    }
    return rawUrl;
  }
}

/**
 * Extracts only variable / header names from MCP config objects — never raw values.
 */
export function extractEnvKeyNames(record: Record<string, string> | undefined): string[] {
  if (!record) {
    return [];
  }
  return Object.keys(record).sort();
}

export function extractSecretRefNames(
  env?: Record<string, string>,
  headers?: Record<string, string>,
): string[] {
  const names = new Set<string>();
  const scan = (val: string) => {
    for (const m of val.matchAll(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g)) {
      if (m[1]) {
        names.add(m[1]);
      }
    }
  };
  for (const v of Object.values(env ?? {})) scan(v);
  for (const v of Object.values(headers ?? {})) scan(v);
  return [...names].sort();
}

export type McpStateValue =
  'stopped' | 'starting' | 'ready' | 'needs_login' | 'failed' | 'unapproved';

/** Single plain status line covering all 3 MCP gates (WP-15 Condition #4). */
export function formatMcpStatusLine(input: {
  approved: boolean;
  scopeEnabled: boolean;
  state: McpStateValue | string;
}): string {
  const approvedText = input.approved ? 'yes' : 'no';
  const scopeText = input.scopeEnabled ? 'On' : 'Off';
  const runningText =
    input.state === 'ready'
      ? 'yes (ready)'
      : input.state === 'starting'
        ? 'starting'
        : `no (${input.state})`;
  return `Approved: ${approvedText} | Scope: ${scopeText} | Running: ${runningText}`;
}

/** Builds a confirmation message listing exact plugin items that will stop working. */
export function formatPluginRemovalMessage(plugin: {
  name: string;
  skills: ReadonlyArray<{ name: string }>;
  commands: ReadonlyArray<{ name: string }>;
  mcpServerNames: readonly string[];
}): string {
  const parts: string[] = [];
  if (plugin.skills.length > 0) {
    parts.push(`Skills: ${plugin.skills.map((s) => `${plugin.name}:${s.name}`).join(', ')}`);
  }
  if (plugin.commands.length > 0) {
    parts.push(`Commands: ${plugin.commands.map((c) => `/${plugin.name}:${c.name}`).join(', ')}`);
  }
  if (plugin.mcpServerNames.length > 0) {
    parts.push(`Bundled MCP servers: ${plugin.mcpServerNames.join(', ')}`);
  }
  const detail =
    parts.length > 0
      ? `\n\nThe following will stop working immediately:\n- ${parts.join('\n- ')}`
      : '\n\nNo active skills, commands, or MCP servers are bundled.';
  return `Remove plugin "${clampPlainText(plugin.name, TEXT_CAPS.name)}"?${detail}`;
}

/** Builds a confirmation message listing exact MCP server tools that will stop working. */
export function formatMcpRemovalMessage(server: {
  name: string;
  cachedTools: ReadonlyArray<{ sanitizedName: string }>;
}): string {
  const toolsList =
    server.cachedTools.length > 0
      ? `\n\nThese tools will stop working immediately:\n- ${server.cachedTools.map((t) => t.sanitizedName).join('\n- ')}`
      : '\n\nNo cached tools are registered for this server.';
  return `Remove MCP server "${clampPlainText(server.name, TEXT_CAPS.name)}"?${toolsList}`;
}

/** In-place single-row patch for `mcp` stream events (never refetches full table). */
export function patchById<T extends { id: string }>(
  list: readonly T[],
  action: 'upsert' | 'remove',
  itemOrId: T | string,
): T[] {
  if (action === 'remove') {
    const id = typeof itemOrId === 'string' ? itemOrId : itemOrId.id;
    return list.filter((entry) => entry.id !== id);
  }
  const item = itemOrId as T;
  const idx = list.findIndex((entry) => entry.id === item.id);
  if (idx === -1) {
    return [...list, item];
  }
  return list.map((entry, i) => (i === idx ? item : entry));
}

export interface ScopeToolEntry {
  name: string;
  source: 'builtin' | 'mcp' | 'plugin';
  risk: 'read' | 'write' | 'execute' | 'network';
  enabled: boolean;
  reason: string;
  parentServerId?: string | undefined;
  parentPluginId?: string | undefined;
}

export interface ScopePluginEntry {
  id: string;
  name: string;
  description: string;
}

export interface ScopeServerEntry {
  id: string;
  name: string;
  source: string;
  approved: boolean;
}

export interface ScopeServerGroup {
  server: ScopeServerEntry;
  tools: ScopeToolEntry[];
  parentPluginName: string | null;
}

export interface ScopeGroups {
  plugins: ScopePluginEntry[];
  servers: ScopeServerGroup[];
  builtinTools: ScopeToolEntry[];
  orphanMcpTools: ScopeToolEntry[];
}

/**
 * Groups Scopes matrix rows cleanly: Plugins, MCP servers (with child tools nested
 * directly under their parent server), and Built-in tools, filtered by `searchQuery`.
 */
export function buildScopeGroups(input: {
  plugins: readonly ScopePluginEntry[];
  servers: readonly ScopeServerEntry[];
  tools: readonly ScopeToolEntry[];
  searchQuery: string;
}): ScopeGroups {
  const q = input.searchQuery.trim().toLowerCase();
  const matches = (...fields: Array<string | undefined | null>) =>
    q.length === 0 || fields.some((f) => (f ?? '').toLowerCase().includes(q));

  const pluginById = new Map(input.plugins.map((p) => [p.id, p]));
  const plugins = input.plugins.filter((p) => matches(p.name, p.description));

  const toolsByServer = new Map<string, ScopeToolEntry[]>();
  const builtinTools: ScopeToolEntry[] = [];
  const serverNames = new Set(input.servers.map((s) => s.name));
  const orphanMcpTools: ScopeToolEntry[] = [];

  for (const t of input.tools) {
    if (t.parentServerId && serverNames.has(t.parentServerId)) {
      const arr = toolsByServer.get(t.parentServerId) ?? [];
      arr.push(t);
      toolsByServer.set(t.parentServerId, arr);
    } else if (t.source === 'builtin') {
      if (matches(t.name, t.reason, t.risk)) {
        builtinTools.push(t);
      }
    } else if (matches(t.name, t.reason, t.parentServerId)) {
      orphanMcpTools.push(t);
    }
  }

  const servers: ScopeServerGroup[] = [];
  for (const s of input.servers) {
    const parentPluginId = s.source.startsWith('plugin:') ? s.source.slice(7) : null;
    const parentPluginName = parentPluginId
      ? (pluginById.get(parentPluginId)?.name ?? parentPluginId)
      : null;
    const allChildTools = toolsByServer.get(s.name) ?? [];
    const serverMatches = matches(s.name, parentPluginName, s.source);
    const matchingChildTools = serverMatches
      ? allChildTools
      : allChildTools.filter((t) => matches(t.name, t.reason));

    if (serverMatches || matchingChildTools.length > 0) {
      servers.push({ server: s, tools: matchingChildTools, parentPluginName });
    }
  }

  return { plugins, servers, builtinTools, orphanMcpTools };
}
