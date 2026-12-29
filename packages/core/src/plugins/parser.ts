import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { basename, join, relative, resolve } from 'node:path';
import { parse as parseYaml } from 'yaml';
import { mcpJsonFileSchema } from '../mcp/types.js';
import { getUnpinnedCommandWarnings, parseMcpJson } from '../mcp/config.js';
import { CoreError } from '../router.js';
import { isPathInside, toFsLongPath } from './staging.js';
import {
  MAX_PLUGIN_FRONTMATTER_BYTES,
  MAX_PLUGIN_MANIFEST_BYTES,
  MAX_PLUGIN_MARKDOWN_BYTES,
  MAX_PLUGIN_SKILL_DESC_LEN,
  MAX_PLUGIN_SKILL_NAME_LEN,
  MAX_PLUGIN_SKILLS_PER_PLUGIN,
  MAX_YAML_ALIAS_COUNT,
  pluginManifestSchema,
  type PluginCommandMeta,
  type PluginManifest,
  type PluginMcpServerSpec,
  type PluginSkillMeta,
  type PluginUnsupportedPart,
} from './types.js';

export interface ParsedFrontmatter {
  data: Record<string, unknown>;
  body: string;
}

/**
 * Parses YAML frontmatter using maintained `yaml@2.9.1` with strict input cap,
 * `maxAliasCount: 25`, and safe catching of both `YAMLParseError` and `RangeError`
 * (mitigating deep-nesting DoS).
 */
export function parseMarkdownFrontmatter(raw: string, relPath: string): ParsedFrontmatter {
  if (Buffer.byteLength(raw, 'utf8') > MAX_PLUGIN_MARKDOWN_BYTES) {
    throw new CoreError(
      'INVALID_PARAMS',
      `Markdown file "${relPath}" exceeds ${MAX_PLUGIN_MARKDOWN_BYTES} bytes.`,
    );
  }
  const normalized = raw.replace(/\r\n/g, '\n');
  if (!normalized.startsWith('---\n')) {
    return { data: {}, body: raw };
  }
  const endIdx = normalized.indexOf('\n---\n', 4);
  const eofEndIdx = endIdx === -1 && normalized.endsWith('\n---') ? normalized.length - 4 : -1;
  const closePos = endIdx !== -1 ? endIdx : eofEndIdx;
  if (closePos === -1) {
    throw new CoreError('INVALID_PARAMS', `Unclosed YAML frontmatter in "${relPath}".`);
  }

  const yamlText = normalized.slice(4, closePos);
  if (Buffer.byteLength(yamlText, 'utf8') > MAX_PLUGIN_FRONTMATTER_BYTES) {
    throw new CoreError(
      'INVALID_PARAMS',
      `YAML frontmatter in "${relPath}" exceeds ${MAX_PLUGIN_FRONTMATTER_BYTES} bytes.`,
    );
  }

  let parsed: unknown;
  try {
    parsed = parseYaml(yamlText, { maxAliasCount: MAX_YAML_ALIAS_COUNT });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new CoreError('INVALID_PARAMS', `Invalid YAML frontmatter in "${relPath}": ${msg}`);
  }

  if (parsed === null || parsed === undefined) {
    return { data: {}, body: endIdx !== -1 ? normalized.slice(endIdx + 5) : '' };
  }
  if (typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new CoreError(
      'INVALID_PARAMS',
      `YAML frontmatter in "${relPath}" must be a key/value mapping.`,
    );
  }
  return {
    data: parsed as Record<string, unknown>,
    body: endIdx !== -1 ? normalized.slice(endIdx + 5) : '',
  };
}

/**
 * Detects Claude Code dynamic shell-injection syntax inside command/skill files:
 * inline `` !`command` `` and fenced ```` ```! ... ``` ````.
 * Athanga M10-A NEVER executes these — it flags them cleanly in preview & warnings.
 */
export function detectShellSyntax(markdownBody: string): string[] {
  const matches: string[] = [];
  for (const m of markdownBody.matchAll(/!`([^`\n]+)`/g)) {
    if (m[0]) matches.push(m[0].slice(0, 120));
  }
  for (const m of markdownBody.matchAll(/```!\s*\r?\n([\s\S]*?)```/g)) {
    if (m[0]) matches.push('```! ... ```');
  }
  return matches;
}

/**
 * Plain-text substitution for `$ARGUMENTS`, `$ARGUMENTS[n]`, and positional `$1`..`$9`.
 * Never invokes a shell or `eval`, and leaves any `` !`...` `` syntax untouched as literal text.
 */
export function expandCommandArguments(body: string, argsText: string): string {
  const trimmed = argsText.trim();
  const tokens = trimmed.length > 0 ? trimmed.split(/\s+/) : [];
  return body
    .replace(/\$ARGUMENTS\[(\d+)\]/g, (_m, idxStr: string) => {
      const idx = Number(idxStr);
      return tokens[idx] ?? '';
    })
    .replace(/\$ARGUMENTS\b/g, trimmed)
    .replace(/\$([1-9])\b/g, (_m, idxStr: string) => {
      const idx = Number(idxStr) - 1;
      return tokens[idx] ?? '';
    });
}

/** Replaces `${CLAUDE_PLUGIN_ROOT}` in strings, arrays, and records with `rootPath`. */
export function replacePluginRootVar<T>(value: T, rootPath: string): T {
  if (typeof value === 'string') {
    return value.replaceAll('${CLAUDE_PLUGIN_ROOT}', rootPath) as T;
  }
  if (Array.isArray(value)) {
    return value.map((item) => replacePluginRootVar(item, rootPath)) as T;
  }
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = replacePluginRootVar(v, rootPath);
    }
    return out as T;
  }
  return value;
}

function safeResolvePluginSubpath(rootDir: string, rel: string): string {
  const rootReal = realpathSync(toFsLongPath(rootDir));
  const candidate = resolve(rootDir, rel);
  if (!existsSync(toFsLongPath(candidate))) {
    throw new CoreError('NOT_FOUND', `Referenced plugin path not found: "${rel}".`);
  }
  const candidateReal = realpathSync(toFsLongPath(candidate));
  if (!isPathInside(rootReal, candidateReal)) {
    throw new CoreError('PATH_OUTSIDE_PROJECT', `Plugin path escapes root: "${rel}".`);
  }
  return candidate;
}

function readJsonCapped(filePath: string, relLabel: string): unknown {
  const st = statSync(toFsLongPath(filePath));
  if (st.size > MAX_PLUGIN_MANIFEST_BYTES) {
    throw new CoreError(
      'INVALID_PARAMS',
      `JSON file "${relLabel}" exceeds ${MAX_PLUGIN_MANIFEST_BYTES} bytes.`,
    );
  }
  const text = readFileSync(toFsLongPath(filePath), 'utf8');
  try {
    return JSON.parse(text) as unknown;
  } catch (err) {
    throw new CoreError(
      'INVALID_PARAMS',
      `Invalid JSON in "${relLabel}": ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

function toStringList(value: unknown): string[] {
  if (Array.isArray(value)) {
    return value.filter((v): v is string => typeof v === 'string').map((v) => v.trim());
  }
  if (typeof value === 'string' && value.trim().length > 0) {
    return value
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
  }
  return [];
}

function normalizePluginSlug(raw: string): string {
  const cleaned = raw
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);
  if (!cleaned || cleaned.startsWith('claude-')) {
    return 'local-plugin';
  }
  return cleaned;
}

export interface ParsedPluginFolder {
  name: string;
  displayName: string | null;
  manifestVersion: string | null;
  description: string;
  manifest: Record<string, unknown>;
  skills: PluginSkillMeta[];
  commands: PluginCommandMeta[];
  agentFiles: string[];
  mcpServers: PluginMcpServerSpec[];
  unsupportedParts: PluginUnsupportedPart[];
  warnings: string[];
}

function listCustomOrDefaultPaths(
  pluginDir: string,
  configured: string | string[] | undefined,
  defaultDirName: string,
): string[] {
  if (configured !== undefined) {
    const arr = Array.isArray(configured) ? configured : [configured];
    return arr.map((p) => safeResolvePluginSubpath(pluginDir, p));
  }
  const def = join(pluginDir, defaultDirName);
  return existsSync(toFsLongPath(def)) ? [def] : [];
}

/**
 * Parses a staged or installed plugin folder strictly from disk without running any code.
 * Supports optional `.claude-plugin/plugin.json`, `skills/`, `commands/`, `agents/` (recorded
 * only), `hooks/` (flagged unsupported), and BOTH `.mcp.json` and `plugin.json.mcpServers`.
 */
export function parsePluginDirectory(
  pluginDir: string,
  fallbackFolderName: string,
): ParsedPluginFolder {
  const warnings: string[] = [];
  const unsupportedParts: PluginUnsupportedPart[] = [];
  let manifest: PluginManifest | null = null;
  let rawManifestObj: Record<string, unknown> = {};

  const manifestPath = join(pluginDir, '.claude-plugin', 'plugin.json');
  if (existsSync(toFsLongPath(manifestPath))) {
    const raw = readJsonCapped(manifestPath, '.claude-plugin/plugin.json');
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new CoreError('INVALID_PARAMS', '.claude-plugin/plugin.json must be a JSON object.');
    }
    rawManifestObj = raw as Record<string, unknown>;
    const parsed = pluginManifestSchema.safeParse(raw);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      throw new CoreError(
        'INVALID_PARAMS',
        `Invalid .claude-plugin/plugin.json: ${issue?.path.join('.') || 'root'} ${issue?.message ?? 'validation failed'}`,
      );
    }
    manifest = parsed.data;
  }

  const name = manifest?.name ?? normalizePluginSlug(fallbackFolderName);
  const displayName = manifest?.displayName ?? null;
  const manifestVersion = manifest?.version ?? null;
  const description = (manifest?.description ?? '').slice(0, 1_000);

  // Flag unsupported manifest keys explicitly (never silently dropped).
  if (manifest?.lspServers !== undefined) {
    unsupportedParts.push({
      kind: 'lspServers',
      detail: 'Language servers (lspServers) are not supported yet.',
    });
  }
  if (manifest?.monitors !== undefined) {
    unsupportedParts.push({
      kind: 'monitors',
      detail: 'Background monitors are not supported yet.',
    });
  }
  if (manifest?.userConfig !== undefined) {
    unsupportedParts.push({
      kind: 'userConfig',
      detail: 'Interactive userConfig prompts are not supported yet.',
    });
  }

  // 1. Skills (`skills/*/SKILL.md` — metadata only at load time, `allowed-tools` ignored).
  const skills: PluginSkillMeta[] = [];
  const seenSkillNames = new Set<string>();
  for (const skillRoot of listCustomOrDefaultPaths(pluginDir, manifest?.skills, 'skills')) {
    const st = statSync(toFsLongPath(skillRoot));
    const skillDirs: string[] = [];
    if (st.isDirectory()) {
      const directSkill = join(skillRoot, 'SKILL.md');
      if (existsSync(toFsLongPath(directSkill))) {
        skillDirs.push(skillRoot);
      } else {
        for (const sub of readdirSync(toFsLongPath(skillRoot)).sort()) {
          const subPath = join(skillRoot, sub);
          if (statSync(toFsLongPath(subPath)).isDirectory()) {
            const candidate = join(subPath, 'SKILL.md');
            if (existsSync(toFsLongPath(candidate))) {
              skillDirs.push(subPath);
            }
          }
        }
      }
    }

    for (const sDir of skillDirs) {
      if (skills.length >= MAX_PLUGIN_SKILLS_PER_PLUGIN) {
        warnings.push(
          `Skill count capped at ${MAX_PLUGIN_SKILLS_PER_PLUGIN}; extra skills skipped.`,
        );
        break;
      }
      const skillFile = join(sDir, 'SKILL.md');
      const relPath = relative(pluginDir, skillFile).replace(/\\/g, '/');
      const text = readFileSync(toFsLongPath(skillFile), 'utf8');
      const { data, body } = parseMarkdownFrontmatter(text, relPath);
      const rawName = typeof data['name'] === 'string' ? data['name'].trim() : basename(sDir);
      const skillName = rawName.slice(0, MAX_PLUGIN_SKILL_NAME_LEN);
      if (seenSkillNames.has(skillName)) {
        warnings.push(`Duplicate skill "${skillName}" skipped (${relPath}).`);
        continue;
      }
      seenSkillNames.add(skillName);

      const rawDesc =
        typeof data['description'] === 'string'
          ? data['description'].trim()
          : (body.trim().split('\n')[0]?.trim() ?? '');
      const desc = rawDesc.slice(0, MAX_PLUGIN_SKILL_DESC_LEN);
      const ignoredAllowedTools = toStringList(data['allowed-tools']);
      if (ignoredAllowedTools.length > 0) {
        warnings.push(
          `Skill "${skillName}" declares allowed-tools (${ignoredAllowedTools.join(', ')}) — ignored; Athanga permissions always apply.`,
        );
      }
      const shellMatches = detectShellSyntax(body);
      if (shellMatches.length > 0) {
        warnings.push(
          `Skill "${skillName}" contains shell syntax (${shellMatches[0]}) — not executed by Athanga.`,
        );
      }
      skills.push({
        name: skillName,
        description: desc,
        relPath,
        ignoredAllowedTools,
        ...(typeof data['model'] === 'string' ? { model: data['model'] } : {}),
      });
    }
  }

  // 2. Commands (`commands/*.md` — shell syntax flagged, NEVER executed).
  const commands: PluginCommandMeta[] = [];
  const seenCmdNames = new Set<string>();
  for (const cmdRoot of listCustomOrDefaultPaths(pluginDir, manifest?.commands, 'commands')) {
    const st = statSync(toFsLongPath(cmdRoot));
    const cmdFiles = st.isFile()
      ? [cmdRoot]
      : readdirSync(toFsLongPath(cmdRoot))
          .filter((f) => f.toLowerCase().endsWith('.md'))
          .sort()
          .map((f) => join(cmdRoot, f));

    for (const cmdFile of cmdFiles) {
      const relPath = relative(pluginDir, cmdFile).replace(/\\/g, '/');
      const text = readFileSync(toFsLongPath(cmdFile), 'utf8');
      const { data, body } = parseMarkdownFrontmatter(text, relPath);
      const fallback = basename(cmdFile, '.md');
      const cmdName = (typeof data['name'] === 'string' ? data['name'].trim() : fallback)
        .toLowerCase()
        .replace(/[^a-z0-9_-]+/g, '-');
      if (seenCmdNames.has(cmdName)) {
        warnings.push(`Duplicate command "${cmdName}" skipped (${relPath}).`);
        continue;
      }
      seenCmdNames.add(cmdName);

      const rawDesc =
        typeof data['description'] === 'string'
          ? data['description'].trim()
          : (body.trim().split('\n')[0]?.trim() ?? '');
      const shellMatches = detectShellSyntax(body);
      if (shellMatches.length > 0) {
        warnings.push(
          `Command "/${name}:${cmdName}" contains shell syntax (${shellMatches[0]}) — flagged and NOT executed by Athanga.`,
        );
      }
      commands.push({
        name: cmdName,
        description: rawDesc.slice(0, MAX_PLUGIN_SKILL_DESC_LEN),
        relPath,
        hasShellSyntax: shellMatches.length > 0,
        shellMatches,
      });
    }
  }

  // 3. Agents (`agents/*.md` — stored for WP-18 import; NOT activated in WP-14).
  const agentFiles: string[] = [];
  for (const agentRoot of listCustomOrDefaultPaths(pluginDir, manifest?.agents, 'agents')) {
    const st = statSync(toFsLongPath(agentRoot));
    const files = st.isFile()
      ? [agentRoot]
      : readdirSync(toFsLongPath(agentRoot))
          .filter((f) => f.toLowerCase().endsWith('.md'))
          .sort()
          .map((f) => join(agentRoot, f));
    for (const f of files) {
      agentFiles.push(relative(pluginDir, f).replace(/\\/g, '/'));
    }
  }
  if (agentFiles.length > 0) {
    unsupportedParts.push({
      kind: 'agents',
      detail: `${agentFiles.length} subagent file(s) recorded for WP-18/WP-29; not activated yet.`,
    });
  }

  // 4. Hooks (`hooks/hooks.json` or manifest.hooks — flagged unsupported until WP-29).
  const hasHooksDir =
    manifest?.hooks !== undefined ||
    existsSync(toFsLongPath(join(pluginDir, 'hooks', 'hooks.json')));
  if (hasHooksDir) {
    unsupportedParts.push({
      kind: 'hooks',
      detail: 'Lifecycle hooks (hooks/hooks.json) are deferred to WP-29 and will not run.',
    });
  }

  // 5. MCP servers — support BOTH `.mcp.json` and `plugin.json.mcpServers` (reject duplicates).
  const mcpServers: PluginMcpServerSpec[] = [];
  const seenServerNames = new Set<string>();

  const ingestMcpEntries = (rawObj: unknown, sourceFile: '.mcp.json' | 'plugin.json') => {
    // Support both `{ mcpServers: { ... } }` and flat `{ serverName: { ... } }` maps.
    const wrapped =
      rawObj && typeof rawObj === 'object' && 'mcpServers' in (rawObj as Record<string, unknown>)
        ? rawObj
        : { mcpServers: rawObj };
    const schemaCheck = mcpJsonFileSchema.safeParse(wrapped);
    if (!schemaCheck.success) {
      throw new CoreError(
        'INVALID_PARAMS',
        `Invalid MCP server config in ${sourceFile}: ${schemaCheck.error.issues[0]?.message ?? 'validation failed'}`,
      );
    }
    const entries = parseMcpJson(wrapped);
    for (const entry of entries) {
      if (seenServerNames.has(entry.name)) {
        throw new CoreError(
          'INVALID_PARAMS',
          `Duplicate MCP server "${entry.name}" defined across .mcp.json and plugin.json.`,
        );
      }
      seenServerNames.add(entry.name);
      mcpServers.push({
        name: entry.name,
        transport: entry.transport,
        config: entry.config,
        sourceFile,
      });
    }
  };

  const dotMcpPath = join(pluginDir, '.mcp.json');
  if (existsSync(toFsLongPath(dotMcpPath))) {
    ingestMcpEntries(readJsonCapped(dotMcpPath, '.mcp.json'), '.mcp.json');
  }
  if (manifest?.mcpServers !== undefined) {
    if (typeof manifest.mcpServers === 'string') {
      const customPath = safeResolvePluginSubpath(pluginDir, manifest.mcpServers);
      ingestMcpEntries(readJsonCapped(customPath, manifest.mcpServers), 'plugin.json');
    } else {
      ingestMcpEntries(manifest.mcpServers, 'plugin.json');
    }
  }

  for (const srv of mcpServers) {
    warnings.push(...getUnpinnedCommandWarnings(srv.transport, srv.config));
  }

  return {
    name,
    displayName,
    manifestVersion,
    description,
    manifest: rawManifestObj,
    skills,
    commands,
    agentFiles,
    mcpServers,
    unsupportedParts,
    warnings,
  };
}
