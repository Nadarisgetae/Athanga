import { existsSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { estimateTokens, newId, type Redactor } from '@athanga/shared';
import type { ProjectsLookupRepo } from '../db/repositories.js';
import { resolveInsideRoot } from '../env/files.js';
import type { EventBus } from '../event-bus.js';
import { extractSecretNames, getUnpinnedCommandWarnings } from '../mcp/config.js';
import type { McpManager } from '../mcp/manager.js';
import { CoreError } from '../router.js';
import type { ScopeRulesRepo } from '../scopes/repository.js';
import type { ScopeResolver } from '../scopes/resolver.js';
import {
  expandCommandArguments,
  parseMarkdownFrontmatter,
  parsePluginDirectory,
  replacePluginRootVar,
  type ParsedPluginFolder,
} from './parser.js';
import type { PluginInstallRepo } from './repository.js';
import {
  cleanupStaleStaging,
  copyPluginToStaging,
  hashDirectory,
  isPathInside,
  moveStagingToInstall,
  toFsLongPath,
} from './staging.js';
import {
  MAX_PLUGIN_SKILL_CATALOG_TOKENS,
  RESERVED_APP_COMMANDS,
  type PluginCommandView,
  type PluginInspectPreview,
  type PluginInspectSource,
  type PluginInstallRecord,
  type PluginPublicView,
  type PluginSkillMeta,
  type PluginSkippedCounts,
  type PluginSourceKind,
} from './types.js';

interface StagedEntry {
  stagingId: string;
  stagingDir: string;
  contentHash: string;
  parsed: ParsedPluginFolder;
  version: string;
  versionSource: 'manifest' | 'content_hash';
  sourceKind: PluginSourceKind;
  sourceLabel: string;
  skippedCounts: PluginSkippedCounts;
}

export interface PluginScopeContext {
  mode?: 'chat' | 'ide' | 'agent' | undefined;
  projectId?: string | null | undefined;
  agentId?: string | null | undefined;
  threadId?: string | null | undefined;
  agentAllowedTools?: readonly string[] | null | undefined;
}

export interface PluginManagerDeps {
  readonly dataDir: string;
  readonly repo: PluginInstallRepo;
  readonly projects: ProjectsLookupRepo;
  readonly scopeRules: ScopeRulesRepo;
  readonly scopeResolver: ScopeResolver;
  readonly mcpManager: McpManager;
  readonly redactor: Redactor;
  readonly bus: EventBus;
  /** F-02: checks Main's native folder-dialog grant list. */
  readonly isFolderGranted: (folderPath: string) => boolean;
}

/**
 * Local-folder plugin host (`M10-A`, WP-14).
 * - Inspects only granted folders or granted projects (`F-02`).
 * - Copies to staging, hashes, previews from staged copy, re-hashes on install, moves atomically.
 * - Runtime reads ONLY from `plugin_installs.install_path`, never from source folders.
 * - Never executes plugin code, hooks, scripts, or command shell syntax.
 */
export class PluginManager {
  private readonly pluginsRoot: string;
  private readonly stagingRoot: string;
  private readonly staged = new Map<string, StagedEntry>();

  constructor(private readonly deps: PluginManagerDeps) {
    this.pluginsRoot = join(deps.dataDir, 'plugins');
    this.stagingRoot = join(this.pluginsRoot, '.staging');
    cleanupStaleStaging(this.stagingRoot);
  }

  /** Resolves the source directory strictly through folder grants (F-02) or projectId. */
  private resolveInspectSource(source: PluginInspectSource): {
    sourceDir: string;
    sourceKind: PluginSourceKind;
    sourceLabel: string;
  } {
    if (source.kind === 'grant') {
      const candidate = resolve(source.path);
      if (!existsSync(toFsLongPath(candidate))) {
        throw new CoreError('NOT_FOUND', `Folder not found: ${source.path}`);
      }
      const real = realpathSync(toFsLongPath(candidate));
      if (!this.deps.isFolderGranted(source.path) && !this.deps.isFolderGranted(real)) {
        throw new CoreError(
          'PERMISSION_DENIED',
          `Folder "${source.path}" has not been granted via the folder dialog.`,
        );
      }
      return {
        sourceDir: candidate,
        sourceKind: 'grant',
        sourceLabel: basename(candidate) || candidate,
      };
    }

    const project = this.deps.projects.getById(source.projectId);
    if (!project) {
      throw new CoreError('NOT_FOUND', `Project not found: ${source.projectId}`);
    }
    const target = source.subpath
      ? resolveInsideRoot(project.path, source.subpath)
      : resolve(project.path);
    if (!existsSync(toFsLongPath(target))) {
      throw new CoreError('NOT_FOUND', `Plugin folder not found inside project "${project.name}".`);
    }
    return {
      sourceDir: target,
      sourceKind: 'project',
      sourceLabel: source.subpath ? `${project.name}:${source.subpath}` : project.name,
    };
  }

  private computeFinalInstallDir(name: string, version: string): string {
    const safeVer = version.replace(/[^a-zA-Z0-9._-]+/g, '-').slice(0, 64) || 'local';
    return join(this.pluginsRoot, name, safeVer);
  }

  /**
   * Stage → hash → parse preview (zero child processes!).
   * Returns a preview strictly derived from the staged copy.
   */
  inspect(source: PluginInspectSource): PluginInspectPreview {
    const { sourceDir, sourceKind, sourceLabel } = this.resolveInspectSource(source);
    const stagingId = newId();
    const stagingDir = join(this.stagingRoot, stagingId);

    const copied = copyPluginToStaging(sourceDir, stagingDir);
    let parsed: ParsedPluginFolder;
    try {
      parsed = parsePluginDirectory(stagingDir, basename(sourceDir));
    } catch (err) {
      rmSync(toFsLongPath(stagingDir), { recursive: true, force: true });
      throw err;
    }

    const version = parsed.manifestVersion ?? `hash-${copied.contentHash.slice(0, 12)}`;
    const versionSource: 'manifest' | 'content_hash' = parsed.manifestVersion
      ? 'manifest'
      : 'content_hash';
    const existing = this.deps.repo.getByName(parsed.name);
    const futureInstallDir = this.computeFinalInstallDir(parsed.name, version);

    this.staged.set(stagingId, {
      stagingId,
      stagingDir,
      contentHash: copied.contentHash,
      parsed,
      version,
      versionSource,
      sourceKind,
      sourceLabel,
      skippedCounts: copied.skippedCounts,
    });

    const warnings = [...parsed.warnings];
    if (existing) {
      warnings.push(
        existing.contentHash === copied.contentHash
          ? `Re-installing identical content for "${parsed.name}" (${existing.version}).`
          : `Updating existing plugin "${parsed.name}" (${existing.version} → ${version}); fresh approval required.`,
      );
    }

    return {
      stagingId,
      contentHash: copied.contentHash,
      name: parsed.name,
      displayName: parsed.displayName,
      version,
      versionSource,
      description: parsed.description,
      replacesExisting: Boolean(existing),
      existingVersion: existing?.version ?? null,
      skills: parsed.skills,
      commands: parsed.commands,
      mcpServers: parsed.mcpServers.map((s) => {
        const resolved = replacePluginRootVar(s.config, futureInstallDir);
        return {
          name: `${parsed.name}__${s.name}`,
          transport: s.transport,
          ...(resolved.command ? { command: resolved.command } : {}),
          ...(resolved.args ? { args: resolved.args } : {}),
          ...(resolved.cwd ? { cwd: resolved.cwd } : {}),
          ...(resolved.url ? { url: resolved.url } : {}),
          envKeys: Object.keys(resolved.env ?? extractSecretNames(resolved)).sort(),
          sourceFile: s.sourceFile,
          warnings: getUnpinnedCommandWarnings(s.transport, resolved),
        };
      }),
      agentFiles: parsed.agentFiles,
      unsupportedParts: parsed.unsupportedParts,
      warnings,
      skippedCounts: copied.skippedCounts,
    };
  }

  discardStaging(stagingId: string): boolean {
    const entry = this.staged.get(stagingId);
    if (!entry) {
      return false;
    }
    this.staged.delete(stagingId);
    rmSync(toFsLongPath(entry.stagingDir), { recursive: true, force: true });
    return true;
  }

  /**
   * Re-hashes the staged copy, rejects any change, moves atomically into `<dataDir>/plugins/<name>/<version>`,
   * records `plugin_installs`, and registers bundled MCP servers as `unapproved` (`source: plugin:<id>`).
   * Installed plugins start **Off** everywhere until enabled via M11 scopes.
   */
  async install(stagingId: string, expectedHash: string): Promise<PluginPublicView> {
    const entry = this.staged.get(stagingId);
    if (!entry) {
      throw new CoreError('NOT_FOUND', `Staging entry "${stagingId}" not found or expired.`);
    }

    if (expectedHash !== entry.contentHash) {
      this.discardStaging(stagingId);
      throw new CoreError(
        'PERMISSION_DENIED',
        'Approval hash does not match previewed plugin content; staging discarded.',
      );
    }

    let currentHash: string;
    try {
      currentHash = hashDirectory(entry.stagingDir);
    } catch (err) {
      this.discardStaging(stagingId);
      throw new CoreError(
        'INVALID_PARAMS',
        `Staged plugin copy is unavailable or corrupted: ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    if (currentHash !== entry.contentHash) {
      this.discardStaging(stagingId);
      throw new CoreError(
        'PERMISSION_DENIED',
        'Staged plugin content changed after inspection; install rejected and staging discarded.',
      );
    }

    const existing = this.deps.repo.getByName(entry.parsed.name);
    const pluginId = existing?.id ?? newId();
    const installDir = this.computeFinalInstallDir(entry.parsed.name, entry.version);
    const oldInstallPath = existing?.installPath ?? null;

    // Atomic move into final installed location (zero source re-read!).
    moveStagingToInstall(entry.stagingDir, installDir);
    this.staged.delete(stagingId);

    // If updating from an older version folder, remove old folder cleanly.
    if (
      oldInstallPath &&
      resolve(oldInstallPath).toLowerCase() !== resolve(installDir).toLowerCase() &&
      existsSync(toFsLongPath(oldInstallPath)) &&
      isPathInside(this.pluginsRoot, oldInstallPath)
    ) {
      rmSync(toFsLongPath(oldInstallPath), { recursive: true, force: true });
    }

    // Remove previous bundled MCP servers for this plugin before re-registering updated ones.
    const pluginSourceTag = `plugin:${pluginId}`;
    await this.deps.mcpManager.removeBySource(pluginSourceTag);

    const mcpServerIds: string[] = [];
    const warnings = [...entry.parsed.warnings];
    for (const srv of entry.parsed.mcpServers) {
      const resolvedCfg = replacePluginRootVar(srv.config, installDir);
      const qualifiedName = `${entry.parsed.name}__${srv.name}`;
      try {
        const view = this.deps.mcpManager.add({
          name: qualifiedName,
          source: pluginSourceTag,
          transport: srv.transport,
          config: resolvedCfg,
        });
        mcpServerIds.push(view.id);
      } catch (err) {
        const msg = this.deps.redactor.redactString(
          err instanceof Error ? err.message : String(err),
        );
        warnings.push(`Bundled MCP server "${srv.name}" not registered: ${msg}`);
      }
    }

    const saved = this.deps.repo.upsert({
      id: pluginId,
      name: entry.parsed.name,
      displayName: entry.parsed.displayName,
      version: entry.version,
      versionSource: entry.versionSource,
      description: entry.parsed.description,
      contentHash: entry.contentHash,
      approvedHash: entry.contentHash,
      installPath: installDir,
      sourceKind: entry.sourceKind,
      sourceLabel: entry.sourceLabel,
      manifest: entry.parsed.manifest,
      skills: entry.parsed.skills,
      commands: entry.parsed.commands,
      agentFiles: entry.parsed.agentFiles,
      mcpServerIds,
      unsupportedParts: entry.parsed.unsupportedParts,
      warnings,
      status: 'installed',
      lastError: null,
    });

    const pub = this.toPublicView(saved);
    this.deps.bus.publish('plugins', 'installed', { plugin: pub });
    return pub;
  }

  /** Checks whether a plugin is enabled in M11 scopes for the given context (default OFF!). */
  isPluginEnabled(plugin: PluginInstallRecord, ctx: PluginScopeContext = {}): boolean {
    if (plugin.status !== 'installed') {
      return false;
    }
    if (!plugin.approvedHash || plugin.approvedHash !== plugin.contentHash) {
      return false;
    }
    const res = this.deps.scopeResolver.resolve(
      {
        mode: ctx.mode ?? 'chat',
        projectId: ctx.projectId ?? null,
        agentId: ctx.agentId,
        threadId: ctx.threadId,
        agentAllowedTools: ctx.agentAllowedTools,
      },
      [
        {
          name: `plugin:${plugin.id}`,
          source: 'plugin',
          risk: 'read',
          parentPluginId: plugin.id,
        },
      ],
    );
    return Boolean(res.tools[0]?.enabled);
  }

  toPublicView(record: PluginInstallRecord, ctx?: PluginScopeContext): PluginPublicView {
    const enabledGlobally = this.isPluginEnabled(record, { mode: 'chat', projectId: null });
    const effectiveEnabled = ctx ? this.isPluginEnabled(record, ctx) : enabledGlobally;
    return {
      ...record,
      approved: record.approvedHash !== null && record.approvedHash === record.contentHash,
      enabledGlobally,
      effectiveEnabled,
    };
  }

  list(ctx?: PluginScopeContext): PluginPublicView[] {
    return this.deps.repo.list().map((r) => this.toPublicView(r, ctx));
  }

  get(id: string, ctx?: PluginScopeContext): PluginPublicView | null {
    const rec = this.deps.repo.getById(id);
    return rec ? this.toPublicView(rec, ctx) : null;
  }

  /** Convenience toggle writing an M11 scope rule at global or project level. */
  async setEnabled(
    id: string,
    enabled: boolean,
    projectId?: string | null,
  ): Promise<{ ok: true; enabled: boolean }> {
    const rec = this.deps.repo.getById(id);
    if (!rec) {
      throw new CoreError('NOT_FOUND', `Plugin not found: ${id}`);
    }
    this.deps.scopeRules.upsert({
      level: projectId ? 'project' : 'global',
      scopeId: projectId ?? '',
      targetKind: 'plugin',
      targetId: rec.id,
      setting: enabled ? 'on' : 'off',
    });
    if (!enabled && !projectId) {
      await this.deps.mcpManager.stopBySource(`plugin:${rec.id}`);
    }
    const pub = this.toPublicView(rec, { projectId: projectId ?? null });
    this.deps.bus.publish('plugins', 'updated', { plugin: pub });
    return { ok: true, enabled };
  }

  /** Removes a plugin completely: stops/deletes bundled MCP servers, DB row, and installed copy. */
  async remove(id: string): Promise<boolean> {
    const rec = this.deps.repo.getById(id);
    if (!rec) {
      return false;
    }
    await this.deps.mcpManager.removeBySource(`plugin:${rec.id}`);
    const deleted = this.deps.repo.delete(rec.id);
    if (
      existsSync(toFsLongPath(rec.installPath)) &&
      isPathInside(this.pluginsRoot, rec.installPath)
    ) {
      rmSync(toFsLongPath(rec.installPath), { recursive: true, force: true });
    }
    // Remove empty `<pluginsRoot>/<name>` parent directory if no versions remain.
    const parentDir = resolve(rec.installPath, '..');
    if (
      existsSync(toFsLongPath(parentDir)) &&
      isPathInside(this.pluginsRoot, parentDir) &&
      parentDir.toLowerCase() !== this.pluginsRoot.toLowerCase()
    ) {
      try {
        rmSync(toFsLongPath(parentDir), { recursive: false });
      } catch {
        // Non-empty directory; ignore.
      }
    }
    this.deps.bus.publish('plugins', 'removed', { id: rec.id, name: rec.name });
    return deleted;
  }

  /**
   * Builds the compact skill catalog injected into M6's system prompt (F-31).
   * Metadata only (name + description), strictly capped at `MAX_PLUGIN_SKILL_CATALOG_TOKENS` (1,000).
   */
  buildSkillCatalogForContext(ctx: PluginScopeContext = {}): string {
    const lines: string[] = [];
    let usedTokens = estimateTokens('## Available plugin skills\n', 4);
    let omitted = 0;

    for (const plugin of this.deps.repo.list()) {
      if (!this.isPluginEnabled(plugin, ctx)) {
        continue;
      }
      for (const skill of plugin.skills) {
        const line = `- ${plugin.name}:${skill.name} — ${skill.description}`;
        const cost = estimateTokens(line + '\n', 4);
        if (usedTokens + cost > MAX_PLUGIN_SKILL_CATALOG_TOKENS - 20) {
          omitted += 1;
          continue;
        }
        lines.push(line);
        usedTokens += cost;
      }
    }

    if (lines.length === 0) {
      return '';
    }
    const header =
      '## Available plugin skills\nUse the read-only `Skill` tool with the exact skill name below when relevant:';
    const footer = omitted > 0 ? `\n[+${omitted} more skill(s) omitted due to catalog cap]` : '';
    return `${header}\n${lines.join('\n')}${footer}`;
  }

  /** Resolves an active skill for the read-only `Skill` tool. */
  resolveActiveSkill(
    rawName: string,
    ctx: PluginScopeContext = {},
  ):
    | { ok: true; plugin: PluginInstallRecord; skill: PluginSkillMeta }
    | { ok: false; error: string } {
    const colonIdx = rawName.indexOf(':');
    const pluginFilter = colonIdx > 0 ? rawName.slice(0, colonIdx) : null;
    const skillName = colonIdx > 0 ? rawName.slice(colonIdx + 1) : rawName;

    const matches: Array<{
      plugin: PluginInstallRecord;
      skill: PluginSkillMeta;
      enabled: boolean;
    }> = [];
    for (const plugin of this.deps.repo.list()) {
      if (pluginFilter && plugin.name !== pluginFilter) {
        continue;
      }
      const skill = plugin.skills.find((s) => s.name === skillName);
      if (skill) {
        matches.push({ plugin, skill, enabled: this.isPluginEnabled(plugin, ctx) });
      }
    }

    const active = matches.filter((m) => m.enabled);
    if (active.length === 1) {
      return { ok: true, plugin: active[0]!.plugin, skill: active[0]!.skill };
    }
    if (active.length > 1) {
      return {
        ok: false,
        error: `Skill "${rawName}" is ambiguous across plugins: ${active.map((a) => `${a.plugin.name}:${a.skill.name}`).join(', ')}.`,
      };
    }
    if (matches.length > 0) {
      return {
        ok: false,
        error: `Plugin "${matches[0]!.plugin.name}" is disabled by scope for this context.`,
      };
    }
    return { ok: false, error: `Skill "${rawName}" not found.` };
  }

  /** Lists active slash commands with built-in clash detection and ambiguity reporting. */
  listCommands(ctx: PluginScopeContext = {}): PluginCommandView[] {
    const activeEntries: Array<{
      plugin: PluginInstallRecord;
      cmd: PluginInstallRecord['commands'][number];
    }> = [];
    const shortNameOwners = new Map<string, string[]>();

    for (const plugin of this.deps.repo.list()) {
      if (!this.isPluginEnabled(plugin, ctx)) {
        continue;
      }
      for (const cmd of plugin.commands) {
        activeEntries.push({ plugin, cmd });
        const list = shortNameOwners.get(cmd.name) ?? [];
        list.push(plugin.name);
        shortNameOwners.set(cmd.name, list);
      }
    }

    const builtinSet = new Set(RESERVED_APP_COMMANDS);
    return activeEntries.map(({ plugin, cmd }) => {
      const owners = shortNameOwners.get(cmd.name) ?? [];
      const shadowedByBuiltin = builtinSet.has(cmd.name);
      const ambiguousWith =
        owners.length > 1
          ? owners.filter((o) => o !== plugin.name).map((o) => `/${o}:${cmd.name}`)
          : [];
      const namespacedTrigger = `/${plugin.name}:${cmd.name}`;
      return {
        trigger: shadowedByBuiltin || owners.length > 1 ? namespacedTrigger : `/${cmd.name}`,
        namespacedTrigger,
        pluginId: plugin.id,
        pluginName: plugin.name,
        name: cmd.name,
        description: cmd.description,
        hasShellSyntax: cmd.hasShellSyntax,
        shadowedByBuiltin,
        ambiguousWith,
      };
    });
  }

  /**
   * Expands a plugin slash command from its installed copy using plain-text `$ARGUMENTS`
   * replacement only. NEVER executes `` !`...` `` or fenced ```` ```! ```` shell syntax.
   */
  expandCommand(
    trigger: string,
    argsText = '',
    ctx: PluginScopeContext = {},
  ): {
    text: string;
    pluginId: string;
    commandName: string;
    hasShellSyntax: boolean;
    warnings: string[];
  } {
    const normalized = trigger.trim().startsWith('/') ? trigger.trim().slice(1) : trigger.trim();
    const colonIdx = normalized.indexOf(':');
    const pluginFilter = colonIdx > 0 ? normalized.slice(0, colonIdx) : null;
    const cmdName = colonIdx > 0 ? normalized.slice(colonIdx + 1) : normalized;

    if (!pluginFilter && RESERVED_APP_COMMANDS.includes(cmdName)) {
      throw new CoreError(
        'INVALID_PARAMS',
        `"/${cmdName}" is a built-in command. Use "/<plugin-name>:${cmdName}" to run a plugin command.`,
      );
    }

    const matches: Array<{
      plugin: PluginInstallRecord;
      cmd: PluginInstallRecord['commands'][number];
    }> = [];
    for (const plugin of this.deps.repo.list()) {
      if (!this.isPluginEnabled(plugin, ctx)) {
        continue;
      }
      if (pluginFilter && plugin.name !== pluginFilter) {
        continue;
      }
      const cmd = plugin.commands.find((c) => c.name === cmdName);
      if (cmd) {
        matches.push({ plugin, cmd });
      }
    }

    if (matches.length === 0) {
      throw new CoreError('NOT_FOUND', `Active plugin command not found: "/${normalized}".`);
    }
    if (matches.length > 1) {
      throw new CoreError(
        'INVALID_PARAMS',
        `Command "/${cmdName}" is ambiguous. Use one of: ${matches.map((m) => `/${m.plugin.name}:${m.cmd.name}`).join(', ')}.`,
      );
    }

    const { plugin, cmd } = matches[0]!;
    const pluginRoot = resolve(plugin.installPath);
    const cmdFile = resolve(pluginRoot, cmd.relPath);
    if (!existsSync(toFsLongPath(cmdFile))) {
      throw new CoreError(
        'NOT_FOUND',
        `Installed command file "${cmd.relPath}" missing for plugin "${plugin.name}".`,
      );
    }
    if (
      !isPathInside(realpathSync(toFsLongPath(pluginRoot)), realpathSync(toFsLongPath(cmdFile)))
    ) {
      throw new CoreError(
        'PATH_OUTSIDE_PROJECT',
        `Command file escapes plugin "${plugin.name}" root.`,
      );
    }

    const raw = readFileSync(toFsLongPath(cmdFile), 'utf8');
    const { body } = parseMarkdownFrontmatter(raw, cmd.relPath);
    const replaced = replacePluginRootVar(
      expandCommandArguments(body.trim(), argsText),
      pluginRoot,
    );
    const warnings: string[] = [];
    if (cmd.hasShellSyntax) {
      warnings.push(
        `Command "/${plugin.name}:${cmd.name}" contains shell syntax (!\`...\` or \`\`\`!) which Athanga does NOT execute.`,
      );
    }
    return {
      text: replaced,
      pluginId: plugin.id,
      commandName: cmd.name,
      hasShellSyntax: cmd.hasShellSyntax,
      warnings,
    };
  }

  /** Re-validates installed copies on startup; marks missing/broken copies without crashing Core. */
  validateInstalledOnStartup(): void {
    for (const rec of this.deps.repo.list()) {
      if (!existsSync(toFsLongPath(rec.installPath))) {
        this.deps.repo.updateStatus(
          rec.id,
          'broken',
          `Installed folder is missing: ${rec.installPath}`,
        );
      }
    }
  }

  dispose(): void {
    for (const entry of this.staged.values()) {
      rmSync(toFsLongPath(entry.stagingDir), { recursive: true, force: true });
    }
    this.staged.clear();
  }
}
