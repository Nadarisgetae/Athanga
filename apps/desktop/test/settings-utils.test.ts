import { describe, expect, it } from 'vitest';
import {
  buildScopeGroups,
  clampPlainText,
  extractEnvKeyNames,
  extractSecretRefNames,
  formatMcpRemovalMessage,
  formatMcpStatusLine,
  formatPluginRemovalMessage,
  maskRemoteUrl,
  patchById,
} from '../src/renderer/src/settings-utils.js';

describe('WP-15 settings-utils', () => {
  it('masks remote URL query params and userinfo while keeping origin and path', () => {
    expect(maskRemoteUrl('https://user:pass@api.example.com/mcp?token=secret123&mode=sse')).toBe(
      'https://***:***@api.example.com/mcp?token=***&mode=***',
    );
    expect(maskRemoteUrl('not a url?key=topsecret')).toBe('not a url?***');
    expect(maskRemoteUrl('https://example.com/v1')).toBe('https://example.com/v1');
  });

  it('extracts only env/secret names, never values', () => {
    expect(extractEnvKeyNames({ Z_KEY: 'secret-z', A_KEY: 'secret-a' })).toEqual([
      'A_KEY',
      'Z_KEY',
    ]);
    expect(
      extractSecretRefNames(
        { TOKEN: '${MY_API_KEY}' },
        { Authorization: 'Bearer ${REMOTE_TOKEN}' },
      ),
    ).toEqual(['MY_API_KEY', 'REMOTE_TOKEN']);
  });

  it('clamps long outside text safely', () => {
    const out = clampPlainText('x'.repeat(300), 100);
    expect(out.length).toBeLessThanOrEqual(100);
    expect(out).toContain('[truncated]');
  });

  it('formats one plain status line covering all 3 MCP gates', () => {
    expect(formatMcpStatusLine({ approved: false, scopeEnabled: false, state: 'unapproved' })).toBe(
      'Approved: no | Scope: Off | Running: no (unapproved)',
    );
    expect(formatMcpStatusLine({ approved: true, scopeEnabled: true, state: 'ready' })).toBe(
      'Approved: yes | Scope: On | Running: yes (ready)',
    );
  });

  it('lists exact affected items in plugin and MCP removal confirmations', () => {
    const pluginMsg = formatPluginRemovalMessage({
      name: 'sample-plugin',
      skills: [{ name: 'greeter' }],
      commands: [{ name: 'hello' }],
      mcpServerNames: ['sample-plugin__dot-sample'],
    });
    expect(pluginMsg).toContain('sample-plugin:greeter');
    expect(pluginMsg).toContain('/sample-plugin:hello');
    expect(pluginMsg).toContain('sample-plugin__dot-sample');

    const mcpMsg = formatMcpRemovalMessage({
      name: 'notes-srv',
      cachedTools: [{ sanitizedName: 'mcp__notes-srv__read_note' }],
    });
    expect(mcpMsg).toContain('mcp__notes-srv__read_note');
  });

  it('patches single entries in place for stream events', () => {
    const initial = [
      { id: '1', name: 'a' },
      { id: '2', name: 'b' },
    ];
    expect(patchById(initial, 'upsert', { id: '2', name: 'b2' })).toEqual([
      { id: '1', name: 'a' },
      { id: '2', name: 'b2' },
    ]);
    expect(patchById(initial, 'upsert', { id: '3', name: 'c' })).toHaveLength(3);
    expect(patchById(initial, 'remove', '1')).toEqual([{ id: '2', name: 'b' }]);
  });

  it('nests MCP tools directly under their parent server and filters by search', () => {
    const groups = buildScopeGroups({
      plugins: [{ id: 'p1', name: 'sample-plugin', description: 'Demo' }],
      servers: [{ id: 's1', name: 'notes', source: 'plugin:p1', approved: true }],
      tools: [
        { name: 'Read', source: 'builtin', risk: 'read', enabled: true, reason: 'on: default' },
        {
          name: 'mcp__notes__get',
          source: 'mcp',
          risk: 'network',
          enabled: false,
          reason: 'off: default for mcp',
          parentServerId: 'notes',
          parentPluginId: 'p1',
        },
      ],
      searchQuery: 'notes__get',
    });
    expect(groups.plugins).toHaveLength(0);
    expect(groups.builtinTools).toHaveLength(0);
    expect(groups.servers).toHaveLength(1);
    expect(groups.servers[0]?.parentPluginName).toBe('sample-plugin');
    expect(groups.servers[0]?.tools.map((t) => t.name)).toEqual(['mcp__notes__get']);
  });
});
