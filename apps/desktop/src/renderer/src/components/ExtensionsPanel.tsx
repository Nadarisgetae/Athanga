import { useState } from 'react';
import type { RendererRpcClient } from '../rpc-client.js';
import {
  TEXT_CAPS,
  clampPlainText,
  extractEnvKeyNames,
  extractSecretRefNames,
  formatMcpRemovalMessage,
  formatMcpStatusLine,
  formatPluginRemovalMessage,
  maskRemoteUrl,
} from '../settings-utils.js';

export interface PluginInspectPreviewData {
  stagingId: string;
  contentHash: string;
  name: string;
  displayName: string | null;
  version: string;
  versionSource: 'manifest' | 'content_hash';
  description: string;
  replacesExisting: boolean;
  existingVersion: string | null;
  skills: Array<{ name: string; description: string; ignoredAllowedTools: string[] }>;
  commands: Array<{ name: string; description: string; hasShellSyntax: boolean }>;
  mcpServers: Array<{
    name: string;
    transport: 'stdio' | 'http' | 'sse';
    command?: string;
    args?: string[];
    cwd?: string;
    url?: string;
    envKeys: string[];
    sourceFile: '.mcp.json' | 'plugin.json';
    warnings: string[];
  }>;
  agentFiles: string[];
  unsupportedParts: Array<{ kind: string; detail: string }>;
  warnings: string[];
  skippedCounts: { git: number; nodeModules: number };
}

export interface PluginItem {
  id: string;
  name: string;
  displayName: string | null;
  version: string;
  versionSource: 'manifest' | 'content_hash';
  description: string;
  contentHash: string;
  approved: boolean;
  enabledGlobally: boolean;
  effectiveEnabled: boolean;
  skills: Array<{ name: string; description: string; ignoredAllowedTools: string[] }>;
  commands: Array<{ name: string; description: string; hasShellSyntax: boolean }>;
  agentFiles: string[];
  mcpServerIds: string[];
  unsupportedParts: Array<{ kind: string; detail: string }>;
  warnings: string[];
  status: 'installed' | 'broken';
  lastError: string | null;
}

export interface McpServerItem {
  id: string;
  name: string;
  source: string;
  transport: 'stdio' | 'http' | 'sse';
  config: {
    command?: string;
    args?: string[];
    cwd?: string;
    env?: Record<string, string>;
    url?: string;
    headers?: Record<string, string>;
  };
  fingerprint: string;
  approvedFingerprint: string | null;
  approved: boolean;
  approvalLabel: string;
  warnings: string[];
  state: 'stopped' | 'starting' | 'ready' | 'needs_login' | 'failed' | 'unapproved';
  cachedTools: Array<{
    rawName?: string;
    sanitizedName: string;
    description?: string;
  }>;
  lastError: string | null;
  stderrTail: string | null;
}

export interface ExtensionsPanelProps {
  client: RendererRpcClient | null;
  plugins: PluginItem[];
  mcpServers: McpServerItem[];
  scopeEnabledByServerName: Record<string, boolean>;
  loadError: string | null;
  initialPreview?: PluginInspectPreviewData | null;
  initialExpandedApprovalId?: string | null;
  onRefresh: () => Promise<void>;
  onPickFolder?: () => Promise<string | null>;
  onNotice: (msg: string | null) => void;
}

export function ExtensionsPanel({
  client,
  plugins,
  mcpServers,
  scopeEnabledByServerName,
  loadError,
  initialPreview = null,
  initialExpandedApprovalId = null,
  onRefresh,
  onPickFolder,
  onNotice,
}: ExtensionsPanelProps) {
  const [preview, setPreview] = useState<PluginInspectPreviewData | null>(initialPreview);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  // MCP approval panel disclosure: Approve button stays disabled until details are visible.
  const [expandedApprovalId, setExpandedApprovalId] = useState<string | null>(
    initialExpandedApprovalId,
  );
  const [expandedStderrId, setExpandedStderrId] = useState<string | null>(null);

  // Add MCP server form
  const [newName, setNewName] = useState('');
  const [newTransport, setNewTransport] = useState<'stdio' | 'http' | 'sse'>('stdio');
  const [newCommand, setNewCommand] = useState('');
  const [newArgs, setNewArgs] = useState('');
  const [newUrl, setNewUrl] = useState('');
  const [mcpError, setMcpError] = useState<string | null>(null);

  const handlePickAndInspect = async () => {
    if (!client) return;
    setPreviewError(null);
    const picker = onPickFolder ?? (() => window.athangaShell.pickFolder());
    const chosen = await picker();
    if (!chosen) return;
    setBusy(true);
    try {
      const res = await client.request<PluginInspectPreviewData>('plugins.inspect', {
        source: { kind: 'grant', path: chosen },
      });
      setPreview(res.result);
    } catch (err) {
      setPreview(null);
      setPreviewError(clampPlainText(formatErr(err), TEXT_CAPS.error));
    } finally {
      setBusy(false);
    }
  };

  const handleInstallPreview = async () => {
    if (!client || !preview) return;
    setBusy(true);
    setPreviewError(null);
    try {
      await client.request('plugins.install', {
        stagingId: preview.stagingId,
        expectedHash: preview.contentHash,
      });
      setPreview(null);
      onNotice(null);
      await onRefresh();
    } catch (err) {
      // Show Core's refusal verbatim (e.g. if folder/staging content changed).
      setPreviewError(clampPlainText(formatErr(err), TEXT_CAPS.error));
    } finally {
      setBusy(false);
    }
  };

  const handleDiscardPreview = async () => {
    if (!preview) return;
    if (client) {
      await client
        .request('plugins.discardStaging', { stagingId: preview.stagingId })
        .catch(() => undefined);
    }
    setPreview(null);
    setPreviewError(null);
  };

  const handleRemovePlugin = async (plugin: PluginItem) => {
    if (!client) return;
    const bundledNames = mcpServers
      .filter((s) => s.source === `plugin:${plugin.id}`)
      .map((s) => s.name);
    const ok = window.confirm(
      formatPluginRemovalMessage({
        name: plugin.name,
        skills: plugin.skills,
        commands: plugin.commands,
        mcpServerNames: bundledNames,
      }),
    );
    if (!ok) return;
    try {
      await client.request('plugins.remove', { id: plugin.id });
      await onRefresh();
    } catch (err) {
      onNotice(clampPlainText(`Could not remove plugin: ${formatErr(err)}`, TEXT_CAPS.error));
    }
  };

  const handleAddMcp = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!client || !newName.trim()) return;
    setMcpError(null);
    try {
      const config =
        newTransport === 'stdio'
          ? {
              command: newCommand.trim(),
              args: newArgs.trim().split(/\s+/).filter(Boolean),
            }
          : { url: newUrl.trim() };
      await client.request('mcp.add', {
        name: newName.trim(),
        transport: newTransport,
        config,
      });
      setNewName('');
      setNewCommand('');
      setNewArgs('');
      setNewUrl('');
      await onRefresh();
    } catch (err) {
      setMcpError(clampPlainText(formatErr(err), TEXT_CAPS.error));
    }
  };

  const handleApproveMcp = async (server: McpServerItem) => {
    if (!client || expandedApprovalId !== server.id) return;
    setMcpError(null);
    try {
      // Send the exact fingerprint currently visible in the approval box.
      await client.request('mcp.approve', {
        id: server.id,
        fingerprint: server.fingerprint,
      });
      await onRefresh();
    } catch (err) {
      setMcpError(clampPlainText(formatErr(err), TEXT_CAPS.error));
    }
  };

  const handleStartMcp = async (server: McpServerItem) => {
    if (!client) return;
    setMcpError(null);
    try {
      await client.request('mcp.start', { id: server.id });
    } catch (err) {
      setMcpError(clampPlainText(formatErr(err), TEXT_CAPS.error));
    }
  };

  const handleStopMcp = async (server: McpServerItem) => {
    if (!client) return;
    setMcpError(null);
    try {
      await client.request('mcp.stop', { id: server.id });
    } catch (err) {
      setMcpError(clampPlainText(formatErr(err), TEXT_CAPS.error));
    }
  };

  const handleRemoveMcp = async (server: McpServerItem) => {
    if (!client) return;
    const ok = window.confirm(
      formatMcpRemovalMessage({
        name: server.name,
        cachedTools: server.cachedTools,
      }),
    );
    if (!ok) return;
    try {
      await client.request('mcp.remove', { id: server.id });
      await onRefresh();
    } catch (err) {
      setMcpError(clampPlainText(formatErr(err), TEXT_CAPS.error));
    }
  };

  return (
    <section className="panel" aria-label="Extensions">
      <h1>Extensions</h1>
      <p className="note">
        Install local Claude Code plugins and manage MCP servers. Nothing runs until approved and
        switched On in Scopes.
      </p>

      {loadError && (
        <div className="error-box" role="alert">
          <span>{clampPlainText(loadError, TEXT_CAPS.error)}</span>{' '}
          <button type="button" onClick={() => void onRefresh()}>
            Retry
          </button>
        </div>
      )}

      {/* --- Plugins --- */}
      <h2>Plugins</h2>
      <div className="row">
        <button
          type="button"
          disabled={!client || busy}
          onClick={() => void handlePickAndInspect()}
        >
          Install plugin from folder…
        </button>
        <button type="button" disabled={!client} onClick={() => void onRefresh()}>
          Refresh
        </button>
      </div>

      {previewError && (
        <div className="error-box" role="alert" data-testid="plugin-error">
          {previewError}
        </div>
      )}

      {preview && (
        <div className="box" data-testid="plugin-preview">
          <h3>
            Preview: {clampPlainText(preview.name, TEXT_CAPS.name)} ({preview.version})
          </h3>
          {preview.description && (
            <p>{clampPlainText(preview.description, TEXT_CAPS.description)}</p>
          )}
          <div className="note">
            Hash: <code>{preview.contentHash}</code> | Version source: {preview.versionSource}
            {preview.replacesExisting
              ? ` | Replaces existing version (${preview.existingVersion ?? 'unknown'})`
              : ''}
          </div>
          <ul>
            <li>Skills: {preview.skills.map((s) => s.name).join(', ') || 'none'}</li>
            <li>
              Commands:{' '}
              {preview.commands.map((c) => `/${preview.name}:${c.name}`).join(', ') || 'none'}
            </li>
            <li>Agent files (stored only): {preview.agentFiles.join(', ') || 'none'}</li>
            <li>
              Bundled MCP servers (require separate approval):{' '}
              {preview.mcpServers.length > 0
                ? preview.mcpServers
                    .map((m) => {
                      const target = m.command
                        ? `${m.command} ${(m.args ?? []).join(' ')}`
                        : maskRemoteUrl(m.url);
                      return `${m.name} [${m.transport}] ${target}`;
                    })
                    .join(' ; ')
                : 'none'}
            </li>
          </ul>
          {preview.unsupportedParts.length > 0 && (
            <div className="note">
              <strong>Unsupported parts:</strong>{' '}
              {preview.unsupportedParts
                .map((u) => `${u.kind}: ${clampPlainText(u.detail, TEXT_CAPS.description)}`)
                .join(' | ')}
            </div>
          )}
          {preview.warnings.length > 0 && (
            <div className="note">
              <strong>Warnings:</strong>{' '}
              {preview.warnings.map((w) => clampPlainText(w, TEXT_CAPS.description)).join(' | ')}
            </div>
          )}
          <div className="row">
            <button
              type="button"
              disabled={!client || busy}
              data-testid="plugin-install-btn"
              onClick={() => void handleInstallPreview()}
            >
              Approve &amp; Install
            </button>
            <button type="button" disabled={busy} onClick={() => void handleDiscardPreview()}>
              Cancel
            </button>
          </div>
        </div>
      )}

      {plugins.length === 0 ? (
        <p className="note" data-testid="plugins-empty">
          No plugins installed yet. Click &quot;Install plugin from folder…&quot; to add one.
        </p>
      ) : (
        <table className="data-table">
          <thead>
            <tr>
              <th>Plugin</th>
              <th>Version</th>
              <th>Contents</th>
              <th>Status / Notes</th>
              <th>Actions</th>
            </tr>
          </thead>
          <tbody>
            {plugins.map((p) => (
              <tr key={p.id}>
                <td>
                  <strong>{clampPlainText(p.name, TEXT_CAPS.name)}</strong>
                  {p.description && (
                    <div className="note">
                      {clampPlainText(p.description, TEXT_CAPS.description)}
                    </div>
                  )}
                </td>
                <td>{clampPlainText(p.version, TEXT_CAPS.name)}</td>
                <td className="note">
                  {p.skills.length} skill(s), {p.commands.length} command(s),{' '}
                  {p.mcpServerIds.length} MCP server(s)
                  {p.agentFiles.length > 0 ? `, ${p.agentFiles.length} agent file(s) stored` : ''}
                </td>
                <td className="note">
                  <div>
                    {p.status} | Global scope: {p.enabledGlobally ? 'On' : 'Off'}
                  </div>
                  {p.lastError && <div>Error: {clampPlainText(p.lastError, TEXT_CAPS.error)}</div>}
                  {p.unsupportedParts.length > 0 && (
                    <div>Unsupported: {p.unsupportedParts.map((u) => u.kind).join(', ')}</div>
                  )}
                </td>
                <td>
                  <button type="button" onClick={() => void handleRemovePlugin(p)}>
                    Remove
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}

      {/* --- MCP servers --- */}
      <h2>MCP servers</h2>
      {mcpError && (
        <div className="error-box" role="alert" data-testid="mcp-error">
          {mcpError}
        </div>
      )}

      <form className="box" onSubmit={(e) => void handleAddMcp(e)}>
        <div className="row">
          <label>
            Name{' '}
            <input
              type="text"
              value={newName}
              onChange={(e) => setNewName(e.target.value)}
              placeholder="my-server"
            />
          </label>
          <label>
            Transport{' '}
            <select
              value={newTransport}
              onChange={(e) => setNewTransport(e.target.value as 'stdio' | 'http' | 'sse')}
            >
              <option value="stdio">stdio</option>
              <option value="http">http (https only)</option>
              <option value="sse">sse (https only)</option>
            </select>
          </label>
          {newTransport === 'stdio' ? (
            <>
              <label>
                Command{' '}
                <input
                  type="text"
                  value={newCommand}
                  onChange={(e) => setNewCommand(e.target.value)}
                  placeholder="node"
                />
              </label>
              <label>
                Args{' '}
                <input
                  type="text"
                  value={newArgs}
                  onChange={(e) => setNewArgs(e.target.value)}
                  placeholder="server.js"
                />
              </label>
            </>
          ) : (
            <label>
              URL{' '}
              <input
                type="text"
                value={newUrl}
                onChange={(e) => setNewUrl(e.target.value)}
                placeholder="https://example.com/mcp"
              />
            </label>
          )}
          <button type="submit" disabled={!client || !newName.trim()}>
            Add server
          </button>
        </div>
      </form>

      {mcpServers.length === 0 ? (
        <p className="note" data-testid="mcp-empty">
          No MCP servers added yet.
        </p>
      ) : (
        <table className="data-table">
          <thead>
            <tr>
              <th>Server</th>
              <th>Status</th>
              <th>Actions</th>
            </tr>
          </thead>
          <tbody>
            {mcpServers.map((s) => {
              const scopeEnabled = Boolean(scopeEnabledByServerName[s.name]);
              const detailsOpen = expandedApprovalId === s.id;
              const envNames = extractEnvKeyNames(s.config.env);
              const secretRefs = extractSecretRefNames(s.config.env, s.config.headers);
              const maskedUrl = maskRemoteUrl(s.config.url);
              return (
                <tr key={s.id} data-testid={`mcp-row-${s.name}`}>
                  <td>
                    <div>
                      <strong>{clampPlainText(s.name, TEXT_CAPS.name)}</strong>{' '}
                      <span className="note">
                        ({s.transport}, source: {clampPlainText(s.source, TEXT_CAPS.name)})
                      </span>
                    </div>
                    {s.warnings.length > 0 && (
                      <div className="note">
                        Warnings:{' '}
                        {s.warnings
                          .map((w) => clampPlainText(w, TEXT_CAPS.description))
                          .join(' | ')}
                      </div>
                    )}
                    {detailsOpen && (
                      <div className="box" data-testid={`mcp-approval-details-${s.name}`}>
                        <div className="note">
                          <strong>Fingerprint:</strong> <code>{s.fingerprint}</code>
                        </div>
                        {s.transport === 'stdio' ? (
                          <div className="note">
                            <strong>Command:</strong>{' '}
                            {clampPlainText(
                              `${s.config.command ?? ''} ${(s.config.args ?? []).join(' ')}`,
                              TEXT_CAPS.description,
                            )}
                            {s.config.cwd
                              ? ` | cwd: ${clampPlainText(s.config.cwd, TEXT_CAPS.description)}`
                              : ''}
                          </div>
                        ) : (
                          <div className="note">
                            <strong>URL:</strong> {clampPlainText(maskedUrl, TEXT_CAPS.description)}
                          </div>
                        )}
                        <div className="note">
                          <strong>Env / secret names:</strong>{' '}
                          {[...new Set([...envNames, ...secretRefs])].sort().join(', ') || 'none'}
                        </div>
                      </div>
                    )}
                    {s.cachedTools.length > 0 && (
                      <div className="note">
                        Tools:{' '}
                        {s.cachedTools
                          .map((t) =>
                            clampPlainText(
                              t.description
                                ? `${t.sanitizedName} (${t.description})`
                                : t.sanitizedName,
                              TEXT_CAPS.description,
                            ),
                          )
                          .join(', ')}
                      </div>
                    )}
                    {s.lastError && (
                      <div className="note">
                        Error: {clampPlainText(s.lastError, TEXT_CAPS.error)}
                      </div>
                    )}
                    {expandedStderrId === s.id && s.stderrTail && (
                      <pre className="log-box">
                        {clampPlainText(s.stderrTail, TEXT_CAPS.stderr)}
                      </pre>
                    )}
                  </td>
                  <td data-testid={`mcp-status-${s.name}`}>
                    {formatMcpStatusLine({
                      approved: s.approved,
                      scopeEnabled,
                      state: s.state,
                    })}
                  </td>
                  <td>
                    <div className="row">
                      <button
                        type="button"
                        onClick={() => setExpandedApprovalId(detailsOpen ? null : s.id)}
                      >
                        {detailsOpen ? 'Hide details' : 'Show details'}
                      </button>
                      <button
                        type="button"
                        disabled={!client || !detailsOpen || s.approved}
                        data-testid={`mcp-approve-btn-${s.name}`}
                        onClick={() => void handleApproveMcp(s)}
                      >
                        {s.approved ? 'Approved' : 'Approve'}
                      </button>
                      {s.state === 'ready' ? (
                        <button type="button" onClick={() => void handleStopMcp(s)}>
                          Stop
                        </button>
                      ) : (
                        <button
                          type="button"
                          disabled={!client || !s.approved}
                          onClick={() => void handleStartMcp(s)}
                        >
                          Start
                        </button>
                      )}
                      {s.stderrTail && (
                        <button
                          type="button"
                          onClick={() =>
                            setExpandedStderrId(expandedStderrId === s.id ? null : s.id)
                          }
                        >
                          {expandedStderrId === s.id ? 'Hide stderr' : 'Stderr'}
                        </button>
                      )}
                      <button type="button" onClick={() => void handleRemoveMcp(s)}>
                        Remove
                      </button>
                    </div>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}
    </section>
  );
}

function formatErr(err: unknown): string {
  if (err && typeof err === 'object' && 'message' in err) {
    return String((err as { message: unknown }).message);
  }
  return String(err);
}
