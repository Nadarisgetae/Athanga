import { useState } from 'react';
import type { RendererRpcClient } from '../rpc-client.js';
import {
  TEXT_CAPS,
  buildScopeGroups,
  clampPlainText,
  type ScopePluginEntry,
  type ScopeServerEntry,
  type ScopeToolEntry,
} from '../settings-utils.js';

export interface ProjectSummaryItem {
  id: string;
  name: string;
  path: string;
  trust: 'untrusted' | 'trusted';
}

export interface ScopeRuleData {
  id: string;
  level: 'global' | 'mode' | 'project' | 'agent' | 'thread';
  scopeId: string;
  targetKind: 'tool' | 'server' | 'plugin';
  targetId: string;
  setting: 'on' | 'off' | 'inherit' | 'block';
}

export interface ScopesPanelProps {
  client: RendererRpcClient | null;
  mode: 'chat' | 'ide' | 'agent';
  onModeChange: (mode: 'chat' | 'ide' | 'agent') => void;
  projects: ProjectSummaryItem[];
  selectedProjectId: string | null;
  onProjectChange: (projectId: string | null) => void;
  plugins: ScopePluginEntry[];
  servers: ScopeServerEntry[];
  resolvedTools: ScopeToolEntry[];
  rules: ScopeRuleData[];
  warnings: string[];
  loadError: string | null;
  onRefresh: () => Promise<void>;
}

type CellLevel = 'global' | 'mode' | 'project';

function findRule(
  rules: readonly ScopeRuleData[],
  level: CellLevel,
  scopeId: string,
  targetKind: 'plugin' | 'server' | 'tool',
  targetId: string,
): ScopeRuleData | undefined {
  return rules.find(
    (r) =>
      r.level === level &&
      r.scopeId === scopeId &&
      r.targetKind === targetKind &&
      r.targetId === targetId,
  );
}

/**
 * Plain black-and-white Scopes matrix (`M23-B`, WP-15).
 * Rows grouped into collapsible Plugins, MCP servers (tools nested under server), and Built-in tools.
 * Columns: Item | Global | Mode | Project | Result (why). (Agent/Thread columns arrive in WP-18.)
 */
export function ScopesPanel({
  client,
  mode,
  onModeChange,
  projects,
  selectedProjectId,
  onProjectChange,
  plugins,
  servers,
  resolvedTools,
  rules,
  warnings,
  loadError,
  onRefresh,
}: ScopesPanelProps) {
  const [searchQuery, setSearchQuery] = useState('');
  const [openGroups, setOpenGroups] = useState({
    plugins: true,
    servers: true,
    builtins: true,
  });
  const [actionError, setActionError] = useState<string | null>(null);

  const selectedProject = projects.find((p) => p.id === selectedProjectId) ?? null;
  const groups = buildScopeGroups({
    plugins,
    servers,
    tools: resolvedTools,
    searchQuery,
  });

  const setCell = async (
    level: CellLevel,
    scopeId: string,
    targetKind: 'plugin' | 'server' | 'tool',
    targetId: string,
    value: 'inherit' | 'on' | 'off' | 'block',
  ) => {
    if (!client) return;
    setActionError(null);
    try {
      if (value === 'inherit') {
        const existing = findRule(rules, level, scopeId, targetKind, targetId);
        if (existing) {
          await client.request('scopes.removeRule', { id: existing.id });
        }
      } else {
        await client.request('scopes.setRule', {
          level,
          scopeId,
          targetKind,
          targetId,
          setting: value,
        });
      }
      await onRefresh();
    } catch (err) {
      setActionError(clampPlainText(formatErr(err), TEXT_CAPS.error));
    }
  };

  const renderSelect = (
    level: CellLevel,
    scopeId: string,
    targetKind: 'plugin' | 'server' | 'tool',
    targetId: string,
    disabled = false,
  ) => {
    const rule = findRule(rules, level, scopeId, targetKind, targetId);
    const val = rule?.setting ?? 'inherit';
    return (
      <select
        aria-label={`${targetKind} ${targetId} ${level}`}
        value={val}
        disabled={!client || disabled}
        onChange={(e) =>
          void setCell(
            level,
            scopeId,
            targetKind,
            targetId,
            e.target.value as 'inherit' | 'on' | 'off' | 'block',
          )
        }
      >
        <option value="inherit">Inherit</option>
        <option value="on">On</option>
        <option value="off">Off</option>
        {level === 'global' && <option value="block">Block</option>}
      </select>
    );
  };

  const explainTarget = (
    targetKind: 'plugin' | 'server' | 'tool',
    targetId: string,
    fallback: string,
  ): string => {
    const globalRule = findRule(rules, 'global', '', targetKind, targetId);
    if (globalRule?.setting === 'block') return `off: blocked globally (${targetKind}:${targetId})`;
    const projRule = selectedProjectId
      ? findRule(rules, 'project', selectedProjectId, targetKind, targetId)
      : undefined;
    if (projRule && (projRule.setting === 'on' || projRule.setting === 'off')) {
      return `${projRule.setting}: set by project (db)`;
    }
    const modeRule = findRule(rules, 'mode', mode, targetKind, targetId);
    if (modeRule && (modeRule.setting === 'on' || modeRule.setting === 'off')) {
      return `${modeRule.setting}: set by ${mode} mode`;
    }
    if (globalRule && (globalRule.setting === 'on' || globalRule.setting === 'off')) {
      return `${globalRule.setting}: set by global`;
    }
    return fallback;
  };

  return (
    <section className="panel" aria-label="Scopes">
      <h1>Scopes</h1>
      <p className="note">
        Choose where each plugin, MCP server, and tool is active. Changes apply immediately without
        restarting. (Agent and Thread columns arrive with WP-18.)
      </p>

      {loadError && (
        <div className="error-box" role="alert">
          <span>{clampPlainText(loadError, TEXT_CAPS.error)}</span>{' '}
          <button type="button" onClick={() => void onRefresh()}>
            Retry
          </button>
        </div>
      )}

      {actionError && (
        <div className="error-box" role="alert" data-testid="scopes-action-error">
          {actionError}
        </div>
      )}

      <div className="row">
        <label>
          Mode{' '}
          <select
            value={mode}
            onChange={(e) => onModeChange(e.target.value as 'chat' | 'ide' | 'agent')}
          >
            <option value="chat">chat</option>
            <option value="ide">ide</option>
            <option value="agent">agent</option>
          </select>
        </label>
        <label>
          Project{' '}
          <select
            value={selectedProjectId ?? ''}
            onChange={(e) => onProjectChange(e.target.value || null)}
          >
            <option value="">(None / global view)</option>
            {projects.map((p) => (
              <option key={p.id} value={p.id}>
                {clampPlainText(p.name, TEXT_CAPS.name)} [{p.trust}]
              </option>
            ))}
          </select>
        </label>
        <label>
          Search{' '}
          <input
            type="search"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder="Filter items…"
          />
        </label>
        <button
          type="button"
          onClick={() => setOpenGroups({ plugins: true, servers: true, builtins: true })}
        >
          Expand all
        </button>
        <button
          type="button"
          onClick={() => setOpenGroups({ plugins: false, servers: false, builtins: false })}
        >
          Collapse all
        </button>
        <button type="button" disabled={!client} onClick={() => void onRefresh()}>
          Refresh
        </button>
      </div>

      {selectedProject && (
        <p className="note" data-testid="project-trust-note">
          Selected project: <strong>{clampPlainText(selectedProject.name, TEXT_CAPS.name)}</strong>{' '}
          — status: <strong>{selectedProject.trust}</strong>.{' '}
          {selectedProject.trust === 'untrusted'
            ? 'Runnable items cannot be turned On in an untrusted project. '
            : ''}
          Project trust management arrives with WP-28 (Projects).
        </p>
      )}
      {!selectedProject && (
        <p className="note">Project trust management arrives with WP-28 (Projects).</p>
      )}

      {warnings.length > 0 && (
        <div className="note">
          <strong>Scope warnings:</strong>{' '}
          {warnings.map((w) => clampPlainText(w, TEXT_CAPS.description)).join(' | ')}
        </div>
      )}

      <table className="data-table">
        <thead>
          <tr>
            <th>Item</th>
            <th>Global</th>
            <th>Mode ({mode})</th>
            <th>Project</th>
            <th>Result (why)</th>
          </tr>
        </thead>
        <tbody>
          {/* Group 1: Plugins */}
          <tr className="group-header">
            <td colSpan={5}>
              <button
                type="button"
                className="link-button"
                onClick={() => setOpenGroups((g) => ({ ...g, plugins: !g.plugins }))}
              >
                {openGroups.plugins ? '▼' : '▶'} Plugins ({groups.plugins.length})
              </button>
            </td>
          </tr>
          {openGroups.plugins &&
            (groups.plugins.length === 0 ? (
              <tr>
                <td colSpan={5} className="note">
                  No plugins installed yet.
                </td>
              </tr>
            ) : (
              groups.plugins.map((p) => (
                <tr key={`plugin:${p.id}`}>
                  <td>
                    <strong>{clampPlainText(p.name, TEXT_CAPS.name)}</strong>
                    {p.description && (
                      <div className="note">
                        {clampPlainText(p.description, TEXT_CAPS.description)}
                      </div>
                    )}
                  </td>
                  <td>{renderSelect('global', '', 'plugin', p.id)}</td>
                  <td>{renderSelect('mode', mode, 'plugin', p.id)}</td>
                  <td>
                    {renderSelect(
                      'project',
                      selectedProjectId ?? '',
                      'plugin',
                      p.id,
                      !selectedProjectId,
                    )}
                  </td>
                  <td data-testid={`scope-result-plugin-${p.id}`}>
                    {explainTarget('plugin', p.id, 'off: default for plugin')}
                  </td>
                </tr>
              ))
            ))}

          {/* Group 2: MCP servers with tools nested underneath */}
          <tr className="group-header">
            <td colSpan={5}>
              <button
                type="button"
                className="link-button"
                onClick={() => setOpenGroups((g) => ({ ...g, servers: !g.servers }))}
              >
                {openGroups.servers ? '▼' : '▶'} MCP servers ({groups.servers.length})
              </button>
            </td>
          </tr>
          {openGroups.servers &&
            (groups.servers.length === 0 ? (
              <tr>
                <td colSpan={5} className="note">
                  No MCP servers added yet.
                </td>
              </tr>
            ) : (
              groups.servers.flatMap((grp) => [
                <tr key={`server:${grp.server.id}`}>
                  <td>
                    <strong>{clampPlainText(grp.server.name, TEXT_CAPS.name)}</strong>
                    {grp.parentPluginName && (
                      <span className="note">
                        {' '}
                        (from plugin: {clampPlainText(grp.parentPluginName, TEXT_CAPS.name)})
                      </span>
                    )}
                  </td>
                  <td>{renderSelect('global', '', 'server', grp.server.name)}</td>
                  <td>{renderSelect('mode', mode, 'server', grp.server.name)}</td>
                  <td>
                    {renderSelect(
                      'project',
                      selectedProjectId ?? '',
                      'server',
                      grp.server.name,
                      !selectedProjectId,
                    )}
                  </td>
                  <td>{explainTarget('server', grp.server.name, 'off: default for mcp')}</td>
                </tr>,
                ...grp.tools.map((t) => (
                  <tr key={`tool:${t.name}`} data-testid={`scope-tool-${t.name}`}>
                    <td style={{ paddingLeft: '24px' }}>
                      ↳ {clampPlainText(t.name, TEXT_CAPS.name)}{' '}
                      <span className="note">({t.risk})</span>
                    </td>
                    <td>{renderSelect('global', '', 'tool', t.name)}</td>
                    <td>{renderSelect('mode', mode, 'tool', t.name)}</td>
                    <td>
                      {renderSelect(
                        'project',
                        selectedProjectId ?? '',
                        'tool',
                        t.name,
                        !selectedProjectId,
                      )}
                    </td>
                    <td data-testid={`scope-result-tool-${t.name}`}>{t.reason}</td>
                  </tr>
                )),
              ])
            ))}

          {/* Group 3: Built-in tools */}
          <tr className="group-header">
            <td colSpan={5}>
              <button
                type="button"
                className="link-button"
                onClick={() => setOpenGroups((g) => ({ ...g, builtins: !g.builtins }))}
              >
                {openGroups.builtins ? '▼' : '▶'} Built-in tools ({groups.builtinTools.length})
              </button>
            </td>
          </tr>
          {openGroups.builtins &&
            (groups.builtinTools.length === 0 ? (
              <tr>
                <td colSpan={5} className="note">
                  No matching built-in tools.
                </td>
              </tr>
            ) : (
              groups.builtinTools.map((t) => (
                <tr key={`builtin:${t.name}`}>
                  <td>
                    {clampPlainText(t.name, TEXT_CAPS.name)}{' '}
                    <span className="note">({t.risk})</span>
                  </td>
                  <td>{renderSelect('global', '', 'tool', t.name)}</td>
                  <td>{renderSelect('mode', mode, 'tool', t.name)}</td>
                  <td>
                    {renderSelect(
                      'project',
                      selectedProjectId ?? '',
                      'tool',
                      t.name,
                      !selectedProjectId,
                    )}
                  </td>
                  <td data-testid={`scope-result-tool-${t.name}`}>{t.reason}</td>
                </tr>
              ))
            ))}
        </tbody>
      </table>
    </section>
  );
}

function formatErr(err: unknown): string {
  if (err && typeof err === 'object' && 'message' in err) {
    return String((err as { message: unknown }).message);
  }
  return String(err);
}
