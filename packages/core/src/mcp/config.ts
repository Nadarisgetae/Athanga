import { createHash } from 'node:crypto';
import type { JsonSchemaObject } from '@athanga/shared';
import { CoreError } from '../router.js';
import { mcpJsonFileSchema, type McpServerConfig, type McpTransportKind } from './types.js';

export const MAX_MCP_TOOLS_PER_SERVER = 64;
export const MAX_MCP_TOOL_NAME_LEN = 64;
export const MAX_MCP_DESCRIPTION_LEN = 500;
export const MAX_MCP_SCHEMA_BYTES = 16 * 1024;
export const MAX_MCP_STDERR_BYTES = 8 * 1024;

/** Minimal safe base environment variables on Windows (WP-13 Condition #10). */
export const MCP_WINDOWS_SAFE_BASE_ENV: readonly string[] = [
  'PATH',
  'SystemRoot',
  'TEMP',
  'USERPROFILE',
  'PATHEXT',
  'COMSPEC',
];

const POSIX_SAFE_BASE_ENV: readonly string[] = ['PATH', 'HOME', 'TMPDIR', 'LANG'];

/**
 * Extracts `${NAME}` secret references from config env/headers values.
 */
export function extractSecretNames(config: McpServerConfig): string[] {
  const names = new Set<string>();
  const scan = (val: string) => {
    for (const match of val.matchAll(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g)) {
      if (match[1]) {
        names.add(match[1]);
      }
    }
  };
  for (const v of Object.values(config.env ?? {})) scan(v);
  for (const v of Object.values(config.headers ?? {})) scan(v);
  return Array.from(names).sort();
}

/**
 * Deterministic SHA-256 fingerprint covering:
 * - stdio: `{ transport, command, args, cwd, envKeys }`
 * - remote (http/sse): `{ transport, url, secretNames }`
 */
export function computeServerFingerprint(
  transport: McpTransportKind,
  config: McpServerConfig,
): string {
  const payload =
    transport === 'stdio'
      ? {
          transport,
          command: config.command ?? '',
          args: config.args ?? [],
          cwd: config.cwd ?? '',
          envKeys: Object.keys(config.env ?? {}).sort(),
        }
      : {
          transport,
          url: config.url ?? '',
          secretNames: extractSecretNames(config),
        };
  return createHash('sha256').update(JSON.stringify(payload), 'utf8').digest('hex');
}

/**
 * Warns when a stdio command pulls an unpinned package dynamically (e.g. `npx -y`, `uvx`).
 */
export function getUnpinnedCommandWarnings(
  transport: McpTransportKind,
  config: McpServerConfig,
): string[] {
  if (transport !== 'stdio' || !config.command) {
    return [];
  }
  const cmd = config.command.toLowerCase().replace(/\\/g, '/').split('/').pop() ?? '';
  const args = config.args ?? [];
  const warnings: string[] = [];

  const isNpx = cmd === 'npx' || cmd === 'npx.cmd' || cmd === 'pnpx' || cmd === 'pnpx.cmd';
  const isUvx = cmd === 'uvx' || cmd === 'uvx.exe';

  if (isNpx) {
    const pkgArg = args.find((a) => !a.startsWith('-'));
    if (!pkgArg || !/@\d+\.\d+\.\d+/.test(pkgArg)) {
      warnings.push(
        `Unpinned command (${config.command} ${args.join(' ')}): pin an exact version (e.g. pkg@1.2.3) so upstream updates cannot change code silently.`,
      );
    }
  } else if (isUvx) {
    const pkgArg = args.find((a) => !a.startsWith('-'));
    if (!pkgArg || !/==\d+\.\d+/.test(pkgArg)) {
      warnings.push(
        `Unpinned command (${config.command} ${args.join(' ')}): pin an exact version (e.g. pkg==1.2.3) before trusting.`,
      );
    }
  }
  return warnings;
}

/**
 * Sanitizes and caps MCP tool names as `mcp__<server>__<tool>` (<= 64 chars, short hash if cut).
 */
export function sanitizeMcpToolName(serverName: string, rawToolName: string): string {
  const cleanPart = (s: string) =>
    s
      .toLowerCase()
      .replace(/[^a-z0-9_-]/g, '_')
      .replace(/_+/g, '_')
      .replace(/^_|_$/g, '') || 'item';

  const full = `mcp__${cleanPart(serverName)}__${cleanPart(rawToolName)}`;
  if (full.length <= MAX_MCP_TOOL_NAME_LEN) {
    return full;
  }
  const shortHash = createHash('sha256')
    .update(`${serverName}:${rawToolName}`)
    .digest('hex')
    .slice(0, 8);
  return `${full.slice(0, MAX_MCP_TOOL_NAME_LEN - 9)}_${shortHash}`;
}

/** Strips ASCII control characters and caps tool description length. */
export function sanitizeMcpDescription(raw: string | undefined): string {
  if (!raw) return '';
  let out = '';
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    if (code >= 0x20 || code === 0x09 || code === 0x0a) {
      out += raw[i]!;
    }
  }
  const cleaned = out.trim();
  return cleaned.length > MAX_MCP_DESCRIPTION_LEN
    ? `${cleaned.slice(0, MAX_MCP_DESCRIPTION_LEN - 1)}…`
    : cleaned;
}

/** Validates and caps an MCP tool input schema to 16 KB. */
export function sanitizeMcpSchema(raw: unknown): JsonSchemaObject {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { type: 'object', properties: {} };
  }
  const json = JSON.stringify(raw);
  if (Buffer.byteLength(json, 'utf8') > MAX_MCP_SCHEMA_BYTES) {
    return { type: 'object', properties: {} };
  }
  const obj = raw as Record<string, unknown>;
  if (obj['type'] !== 'object') {
    return { type: 'object', properties: {} };
  }
  return obj as JsonSchemaObject;
}

/**
 * Remote MCP URL validation:
 * - Allows `https://` for any host.
 * - Allows loopback `http://127.0.0.1` / `http://[::1]` / `http://localhost` ONLY when
 *   `allowLoopback` is explicitly true (tests or user-approved local endpoint).
 */
export function validateMcpRemoteUrl(rawUrl: string, allowLoopback: boolean): string {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new CoreError('INVALID_PARAMS', `Invalid MCP server URL: ${rawUrl}`);
  }
  if (parsed.protocol === 'https:') {
    return parsed.toString();
  }
  const host = parsed.hostname.toLowerCase();
  const isLoopback =
    host === '127.0.0.1' || host === '::1' || host === '[::1]' || host === 'localhost';
  if (parsed.protocol === 'http:' && isLoopback && allowLoopback) {
    return parsed.toString();
  }
  throw new CoreError(
    'PERMISSION_DENIED',
    `Remote MCP servers must use https:// (got "${rawUrl}"). Loopback http:// requires explicit approval.`,
  );
}

/**
 * Builds the minimal safe child environment for stdio MCP servers (WP-13 Condition #10).
 * Never leaks unrelated parent environment secrets.
 */
export function buildMcpChildEnv(
  baseEnv: NodeJS.ProcessEnv,
  configuredEnv: Record<string, string>,
  platform: NodeJS.Platform = process.platform,
): Record<string, string> {
  const allow = platform === 'win32' ? MCP_WINDOWS_SAFE_BASE_ENV : POSIX_SAFE_BASE_ENV;
  const allowSet = new Set(allow.map((k) => (platform === 'win32' ? k.toUpperCase() : k)));
  const result: Record<string, string> = {};

  for (const [key, value] of Object.entries(baseEnv)) {
    if (value === undefined) continue;
    const norm = platform === 'win32' ? key.toUpperCase() : key;
    if (allowSet.has(norm)) {
      result[key] = value;
    }
  }
  for (const [key, value] of Object.entries(configuredEnv)) {
    result[key] = value;
  }
  return result;
}

/** Replaces `${NAME}` references using an async secret resolver (backed by `VaultStore`). */
export async function resolveSecretRefs(
  input: Record<string, string>,
  resolveSecret: (name: string) => Promise<string>,
): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const [key, rawValue] of Object.entries(input)) {
    let value = rawValue;
    const matches = [...rawValue.matchAll(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g)];
    for (const m of matches) {
      const secretName = m[1];
      if (!secretName) continue;
      const resolved = await resolveSecret(secretName);
      value = value.replace(m[0], () => resolved);
    }
    out[key] = value;
  }
  return out;
}

export interface ParsedMcpEntry {
  name: string;
  transport: McpTransportKind;
  config: McpServerConfig;
}

/** Parses Claude Code `.mcp.json` format `{ mcpServers: { ... } }`. */
export function parseMcpJson(rawJson: unknown): ParsedMcpEntry[] {
  const parsed = mcpJsonFileSchema.parse(rawJson);
  const entries: ParsedMcpEntry[] = [];

  for (const [name, raw] of Object.entries(parsed.mcpServers)) {
    const rawType = typeof raw['type'] === 'string' ? raw['type'] : undefined;
    let transport: McpTransportKind;
    if (rawType === 'sse') {
      transport = 'sse';
    } else if (rawType === 'http' || (typeof raw['url'] === 'string' && !raw['command'])) {
      transport = 'http';
    } else {
      transport = 'stdio';
    }

    const config: McpServerConfig = {
      ...(typeof raw['command'] === 'string' ? { command: raw['command'] } : {}),
      ...(Array.isArray(raw['args']) ? { args: raw['args'].map(String) } : {}),
      ...(typeof raw['cwd'] === 'string' ? { cwd: raw['cwd'] } : {}),
      ...(raw['env'] && typeof raw['env'] === 'object'
        ? {
            env: Object.fromEntries(
              Object.entries(raw['env'] as Record<string, unknown>).map(([k, v]) => [k, String(v)]),
            ),
          }
        : {}),
      ...(typeof raw['url'] === 'string' ? { url: raw['url'] } : {}),
      ...(raw['headers'] && typeof raw['headers'] === 'object'
        ? {
            headers: Object.fromEntries(
              Object.entries(raw['headers'] as Record<string, unknown>).map(([k, v]) => [
                k,
                String(v),
              ]),
            ),
          }
        : {}),
    };

    entries.push({ name, transport, config });
  }
  return entries;
}
