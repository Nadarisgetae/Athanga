import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import {
  ExtensionsPanel,
  type McpServerItem,
  type PluginItem,
} from '../src/renderer/src/components/ExtensionsPanel.js';
import { ScopesPanel } from '../src/renderer/src/components/ScopesPanel.js';

describe('WP-15 panel rendering & security checks', () => {
  it('renders outside text safely as escaped plain text, masks remote URL tokens, and disables Approve until details are open', () => {
    const xss = '<img src=x onerror=alert(1)>';
    const plugins: PluginItem[] = [
      {
        id: 'p1',
        name: xss,
        displayName: null,
        version: '1.0.0',
        versionSource: 'manifest',
        description: `desc ${xss}`,
        contentHash: 'hash123456',
        approved: true,
        enabledGlobally: false,
        effectiveEnabled: false,
        skills: [{ name: 's1', description: 'Skill 1', ignoredAllowedTools: [] }],
        commands: [{ name: 'c1', description: 'Cmd 1', hasShellSyntax: false }],
        agentFiles: [],
        mcpServerIds: ['srv1'],
        unsupportedParts: [{ kind: 'hooks', detail: 'deferred' }],
        warnings: [],
        status: 'installed',
        lastError: null,
      },
    ];
    const mcpServers: McpServerItem[] = [
      {
        id: 'srv1',
        name: 'remote-srv',
        source: 'global',
        transport: 'http',
        config: {
          url: 'https://api.example.com/mcp?token=SUPER_SECRET_TOKEN&v=1',
          headers: { Authorization: 'Bearer ${MY_API_KEY}' },
        },
        fingerprint: 'fp-exact-999',
        approvedFingerprint: null,
        approved: false,
        approvalLabel: 'found, not approved',
        warnings: [],
        state: 'unapproved',
        cachedTools: [
          {
            sanitizedName: 'mcp__remote-srv__run',
            description: xss,
          },
        ],
        lastError: null,
        stderrTail: xss,
      },
    ];

    // Closed details: Approve button MUST be disabled!
    const htmlClosed = renderToStaticMarkup(
      React.createElement(ExtensionsPanel, {
        client: null,
        plugins,
        mcpServers,
        scopeEnabledByServerName: { 'remote-srv': false },
        loadError: null,
        onRefresh: async () => undefined,
        onNotice: () => undefined,
      }),
    );

    // Zero raw HTML injected from outside text.
    expect(htmlClosed).not.toContain('<img src=x onerror=alert(1)>');
    expect(htmlClosed).toContain('&lt;img src=x onerror=alert(1)&gt;');
    // Remote URL query token NEVER appears anywhere in DOM.
    expect(htmlClosed).not.toContain('SUPER_SECRET_TOKEN');
    // Single plain status line covering all 3 gates.
    expect(htmlClosed).toContain('Approved: no | Scope: Off | Running: no (unapproved)');
    // Approve button disabled when details are hidden.
    expect(htmlClosed).toMatch(/disabled=""[^>]*data-testid="mcp-approve-btn-remote-srv"/);

    // Open details: masked URL, secret reference NAME only, and exact fingerprint shown.
    const htmlOpen = renderToStaticMarkup(
      React.createElement(ExtensionsPanel, {
        client: null,
        plugins,
        mcpServers,
        scopeEnabledByServerName: { 'remote-srv': false },
        loadError: 'Simulated RPC error',
        initialExpandedApprovalId: 'srv1',
        onRefresh: async () => undefined,
        onNotice: () => undefined,
      }),
    );
    expect(htmlOpen).not.toContain('SUPER_SECRET_TOKEN');
    expect(htmlOpen).toContain('token=***');
    expect(htmlOpen).toContain('MY_API_KEY');
    expect(htmlOpen).toContain('fp-exact-999');
    expect(htmlOpen).toContain('Simulated RPC error');
  });

  it('shows exact scopes.resolve reason text, nests tools under server, and notes untrusted project + WP-28', () => {
    const html = renderToStaticMarkup(
      React.createElement(ScopesPanel, {
        client: null,
        mode: 'chat',
        onModeChange: () => undefined,
        projects: [
          {
            id: 'proj-u',
            name: 'Untrusted Repo',
            path: 'C:\\repo',
            trust: 'untrusted',
          },
        ],
        selectedProjectId: 'proj-u',
        onProjectChange: () => undefined,
        plugins: [{ id: 'p1', name: 'sample-plugin', description: 'Demo' }],
        servers: [{ id: 's1', name: 'notes-srv', source: 'plugin:p1', approved: true }],
        resolvedTools: [
          {
            name: 'Read',
            source: 'builtin',
            risk: 'read',
            enabled: true,
            reason: 'on: default for builtin',
          },
          {
            name: 'mcp__notes-srv__fetch',
            source: 'mcp',
            risk: 'network',
            enabled: false,
            reason: 'off: blocked globally (server:notes-srv)',
            parentServerId: 'notes-srv',
            parentPluginId: 'p1',
          },
        ],
        rules: [],
        warnings: [],
        loadError: null,
        onRefresh: async () => undefined,
      }),
    );

    expect(html).toContain('off: blocked globally (server:notes-srv)');
    expect(html).toContain('on: default for builtin');
    expect(html).toContain('from plugin: sample-plugin');
    expect(html).toContain('untrusted');
    expect(html).toContain('WP-28');
  });

  it('shows plain empty states when no plugins or MCP servers exist', () => {
    const html = renderToStaticMarkup(
      React.createElement(ExtensionsPanel, {
        client: null,
        plugins: [],
        mcpServers: [],
        scopeEnabledByServerName: {},
        loadError: null,
        onRefresh: async () => undefined,
        onNotice: () => undefined,
      }),
    );
    expect(html).toContain('No plugins installed yet.');
    expect(html).toContain('No MCP servers added yet.');
  });
});
