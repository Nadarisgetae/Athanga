import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import type { Tool, ToolResult } from '../tools/types.js';
import type { PluginManager } from './manager.js';
import { parseMarkdownFrontmatter } from './parser.js';
import { isPathInside, toFsLongPath } from './staging.js';

/**
 * Read-only `Skill` tool registered once with `ToolRegistry` (`M8`).
 * - Reads ONLY from the plugin's installed copy (`installPath`).
 * - Enforces M11 scopes (plugin must be active for the current context).
 * - Never executes scripts, never writes files, never modifies permissions (`allowed-tools` ignored).
 */
export function createSkillTool(getManager: () => PluginManager | null): Tool {
  return {
    name: 'Skill',
    description:
      'Read the full instructions of an active plugin skill (read-only; never executes scripts). Pass "name" as "plugin-name:skill-name" or "skill-name".',
    // Registered as a built-in read-only loader so individual plugins remain gated by M11 scopes.
    source: 'builtin',
    risk: 'read',
    inputSchema: {
      type: 'object',
      properties: {
        name: {
          type: 'string',
          description: 'Skill name ("plugin-name:skill-name" or "skill-name").',
        },
        companionPath: {
          type: 'string',
          description:
            'Optional relative path to a companion reference file inside the same skill folder.',
        },
      },
      required: ['name'],
      additionalProperties: false,
    },
    async run(input, ctx): Promise<ToolResult> {
      const manager = getManager();
      if (!manager) {
        return { ok: false, content: 'Plugin host is not initialized.', untrusted: false };
      }

      const rawName = typeof input['name'] === 'string' ? input['name'].trim() : '';
      if (!rawName) {
        return { ok: false, content: 'Skill "name" is required.', untrusted: false };
      }
      const companionPath =
        typeof input['companionPath'] === 'string' ? input['companionPath'].trim() : undefined;

      const resolved = manager.resolveActiveSkill(rawName, {
        mode: ctx.mode ?? 'chat',
        projectId: ctx.projectId,
        agentId: ctx.agentId,
        threadId: ctx.threadId,
        agentAllowedTools: ctx.agentAllowedTools,
      });
      if (!resolved.ok) {
        return { ok: false, content: resolved.error, untrusted: false };
      }

      const { plugin, skill } = resolved;
      const pluginRoot = resolve(plugin.installPath);
      if (!existsSync(toFsLongPath(pluginRoot))) {
        return {
          ok: false,
          content: `Installed copy for plugin "${plugin.name}" is missing.`,
          untrusted: false,
        };
      }
      const pluginRootReal = realpathSync(toFsLongPath(pluginRoot));
      const skillFile = resolve(pluginRoot, skill.relPath);
      if (!existsSync(toFsLongPath(skillFile))) {
        return {
          ok: false,
          content: `Skill file "${skill.relPath}" not found in installed plugin "${plugin.name}".`,
          untrusted: false,
        };
      }
      const skillFileReal = realpathSync(toFsLongPath(skillFile));
      if (!isPathInside(pluginRootReal, skillFileReal)) {
        return {
          ok: false,
          content: `Skill path escapes plugin "${plugin.name}" folder.`,
          untrusted: false,
        };
      }

      if (companionPath) {
        if (companionPath.includes('..') || companionPath.includes('\0')) {
          return {
            ok: false,
            content: 'Companion path cannot contain ".." or null bytes.',
            untrusted: false,
          };
        }
        const skillDir = dirname(skillFileReal);
        const target = resolve(skillDir, companionPath);
        if (!existsSync(toFsLongPath(target))) {
          return {
            ok: false,
            content: `Companion file "${companionPath}" not found in skill "${skill.name}".`,
            untrusted: false,
          };
        }
        const targetReal = realpathSync(toFsLongPath(target));
        if (!isPathInside(skillDir, targetReal) || !isPathInside(pluginRootReal, targetReal)) {
          return {
            ok: false,
            content: `Companion path "${companionPath}" escapes skill "${skill.name}" folder.`,
            untrusted: false,
          };
        }
        const content = readFileSync(toFsLongPath(targetReal), 'utf8');
        return {
          ok: true,
          content: `# Skill companion: ${plugin.name}:${skill.name} (${companionPath})\n\n${content}`,
          untrusted: false,
        };
      }

      const rawText = readFileSync(toFsLongPath(skillFileReal), 'utf8');
      const { body } = parseMarkdownFrontmatter(rawText, skill.relPath);
      const ignoredNote =
        skill.ignoredAllowedTools.length > 0
          ? `\n\n[Note: skill declared allowed-tools (${skill.ignoredAllowedTools.join(', ')}), which Athanga ignores — M12 permissions always apply.]`
          : '';
      return {
        ok: true,
        content: `# Skill: ${plugin.name}:${skill.name}\n\n${body.trim()}${ignoredNote}`,
        untrusted: false,
      };
    },
  };
}
