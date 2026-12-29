import { useState } from 'react';
import type { RendererRpcClient } from '../rpc-client.js';

export interface AllowEverythingConfigData {
  directEnabled: boolean;
  dockerEnabled: boolean;
  scopeWrite: boolean;
  scopeExecute: boolean;
  scopeNetwork: boolean;
  scopeMcpPlugin: boolean;
  allowSecretFiles: boolean;
  allowOutsideProject: boolean;
  overrideTaint: boolean;
}

export interface PermissionRuleItem {
  id: string;
  projectId: string | null;
  riskTier: string;
  toolName: string;
  pattern: string;
  effect: 'allow' | 'ask' | 'deny';
  createdAt: string;
}

export interface AuditLogItem {
  id: string;
  source: string;
  toolName: string;
  riskTier: string;
  target: string;
  decision: string;
  reason: string;
  tainted: boolean;
  createdAt: string;
}

export interface PermissionsPanelProps {
  client: RendererRpcClient | null;
  allowEverything: AllowEverythingConfigData | null;
  rules: PermissionRuleItem[];
  auditEntries: AuditLogItem[];
  auditHasMore: boolean;
  auditDecisionFilter: 'all' | 'allow' | 'ask' | 'deny';
  auditQuery: string;
  auditError: string | null;
  onAuditFilterChange: (decision: 'all' | 'allow' | 'ask' | 'deny', query: string) => void;
  onLoadMoreAudit: () => Promise<void>;
  onRefresh: () => Promise<void>;
  onNotice: (msg: string | null) => void;
}

export function PermissionsPanel({
  client,
  allowEverything,
  rules,
  auditEntries,
  auditHasMore,
  auditDecisionFilter,
  auditQuery,
  auditError,
  onAuditFilterChange,
  onLoadMoreAudit,
  onRefresh,
  onNotice,
}: PermissionsPanelProps) {
  const [testResult, setTestResult] = useState<string | null>(null);

  const updatePolicy = async (patch: Partial<AllowEverythingConfigData>) => {
    if (!client || !allowEverything) return;
    if (patch.directEnabled === true && !allowEverything.directEnabled) {
      const ok = window.confirm(
        'Enable "Allow everything" for DIRECT host runs?\n\nCommands and actions enabled in the reach toggles below will run on your real computer without asking. Explicit Deny rules still win. Continue?',
      );
      if (!ok) return;
    }
    const next = { ...allowEverything, ...patch };
    try {
      await client.request('permissions.setAllowEverything', next);
      onNotice(null);
      await onRefresh();
    } catch (err) {
      onNotice(`Could not save permission policy: ${formatErr(err)}`);
    }
  };

  const handleRemoveRule = async (rule: PermissionRuleItem) => {
    if (!client) return;
    const ok = window.confirm(
      `Delete saved permission rule?\n\n${rule.effect.toUpperCase()} · ${rule.toolName} (${rule.riskTier}) · ${rule.pattern}\nScope: ${rule.projectId ?? 'global'}`,
    );
    if (!ok) return;
    try {
      await client.request('permissions.removeRule', { id: rule.id });
      await onRefresh();
    } catch (err) {
      onNotice(`Could not delete rule: ${formatErr(err)}`);
    }
  };

  const runFake = async (
    label: string,
    payload: {
      riskTier: string;
      target: string;
      tainted?: boolean;
      targetOutsideProject?: boolean;
    },
  ) => {
    if (!client) return;
    try {
      const res = await client.request<{
        decision: string;
        reason: string;
        approvalId: string | null;
      }>('permissions.testFakeTool', payload);
      setTestResult(
        `${label}: ${res.result.decision} — ${res.result.reason}${res.result.approvalId ? ' (approval box opened above)' : ''}`,
      );
      await onRefresh();
    } catch (err) {
      setTestResult(`Error: ${formatErr(err)}`);
    }
  };

  const coveredScopes: string[] = [];
  if (allowEverything?.scopeWrite) coveredScopes.push('write');
  if (allowEverything?.scopeExecute) coveredScopes.push('execute');
  if (allowEverything?.scopeNetwork) coveredScopes.push('network');
  if (allowEverything?.scopeMcpPlugin) coveredScopes.push('mcp/plugin');
  if (allowEverything?.allowSecretFiles) coveredScopes.push('secrets');
  if (allowEverything?.allowOutsideProject) coveredScopes.push('outside-project');
  if (allowEverything?.overrideTaint) coveredScopes.push('tainted-network');

  return (
    <section>
      <h1>Permissions &amp; safety</h1>
      <p className="note">
        Rules live exclusively in <code>athanga.db</code>, never inside project files. Precedence:{' '}
        <strong>deny beats ask beats allow</strong>.
      </p>

      <fieldset className="form-box">
        <legend>Allow everything &amp; reach control (CR-008)</legend>
        <p className="note">
          Direct host: <strong>{allowEverything?.directEnabled ? 'ON' : 'OFF'}</strong> | Docker:{' '}
          <strong>{allowEverything?.dockerEnabled ? 'ON' : 'OFF'}</strong> | Reach:{' '}
          <strong>{coveredScopes.length > 0 ? coveredScopes.join(', ') : 'none'}</strong>
        </p>

        <div className="form-row">
          <label>
            <input
              type="checkbox"
              checked={Boolean(allowEverything?.directEnabled)}
              onChange={(e) => void updatePolicy({ directEnabled: e.target.checked })}
            />{' '}
            Allow everything on <strong>Direct host</strong> (acts on your real computer)
          </label>
          <label>
            <input
              type="checkbox"
              checked={Boolean(allowEverything?.dockerEnabled)}
              onChange={(e) => void updatePolicy({ dockerEnabled: e.target.checked })}
            />{' '}
            Allow everything in <strong>Docker</strong>
          </label>
        </div>

        <p className="note">
          Choose what Allow everything is permitted to cover (explicit Deny rules always win):
        </p>
        <div className="form-row">
          <label>
            <input
              type="checkbox"
              checked={Boolean(allowEverything?.scopeWrite)}
              onChange={(e) => void updatePolicy({ scopeWrite: e.target.checked })}
            />{' '}
            File edits inside project
          </label>
          <label>
            <input
              type="checkbox"
              checked={Boolean(allowEverything?.scopeExecute)}
              onChange={(e) => void updatePolicy({ scopeExecute: e.target.checked })}
            />{' '}
            Shell commands
          </label>
          <label>
            <input
              type="checkbox"
              checked={Boolean(allowEverything?.scopeNetwork)}
              onChange={(e) => void updatePolicy({ scopeNetwork: e.target.checked })}
            />{' '}
            Network requests
          </label>
          <label>
            <input
              type="checkbox"
              checked={Boolean(allowEverything?.scopeMcpPlugin)}
              onChange={(e) => void updatePolicy({ scopeMcpPlugin: e.target.checked })}
            />{' '}
            MCP &amp; plugin tools
          </label>
        </div>
        <div className="form-row">
          <label>
            <input
              type="checkbox"
              checked={Boolean(allowEverything?.allowSecretFiles)}
              onChange={(e) => void updatePolicy({ allowSecretFiles: e.target.checked })}
            />{' '}
            Secret files (<code>.env</code>, keys)
          </label>
          <label>
            <input
              type="checkbox"
              checked={Boolean(allowEverything?.allowOutsideProject)}
              onChange={(e) => void updatePolicy({ allowOutsideProject: e.target.checked })}
            />{' '}
            Paths outside project
          </label>
          <label>
            <input
              type="checkbox"
              checked={Boolean(allowEverything?.overrideTaint)}
              onChange={(e) => void updatePolicy({ overrideTaint: e.target.checked })}
            />{' '}
            Allow tainted network requests (F-18)
          </label>
        </div>
      </fieldset>

      <fieldset className="form-box">
        <legend>Fake tool tester (try approval box)</legend>
        <div className="actions">
          <button
            type="button"
            onClick={() => void runFake('Read', { riskTier: 'read', target: 'src/app.ts' })}
          >
            Fake Read
          </button>
          <button
            type="button"
            onClick={() => void runFake('Read secret', { riskTier: 'read_secret', target: '.env' })}
          >
            Fake Read .env
          </button>
          <button
            type="button"
            onClick={() => void runFake('Write', { riskTier: 'write', target: 'src/smoke.txt' })}
          >
            Fake Write
          </button>
          <button
            type="button"
            onClick={() =>
              void runFake('Chained Execute', {
                riskTier: 'execute',
                target: 'npm test && del /s .',
              })
            }
          >
            Fake Execute (chained)
          </button>
          <button
            type="button"
            onClick={() =>
              void runFake('Tainted Network', {
                riskTier: 'network',
                target: 'https://example.com/api',
                tainted: true,
              })
            }
          >
            Fake Network (tainted)
          </button>
          <button
            type="button"
            onClick={() => void runFake('MCP', { riskTier: 'mcp', target: 'demo-server:action' })}
          >
            Fake MCP
          </button>
        </div>
        {testResult && <p data-testid="fake-tool-result">{testResult}</p>}
      </fieldset>

      <h2>Saved rules (in athanga.db)</h2>
      <table className="plain-table" data-testid="rules-table">
        <thead>
          <tr>
            <th>Scope</th>
            <th>Risk</th>
            <th>Tool</th>
            <th>Pattern</th>
            <th>Effect</th>
            <th>Action</th>
          </tr>
        </thead>
        <tbody>
          {rules.length === 0 ? (
            <tr>
              <td colSpan={6}>No saved rules.</td>
            </tr>
          ) : (
            rules.map((r) => (
              <tr key={r.id}>
                <td>{r.projectId ?? 'global'}</td>
                <td>{r.riskTier}</td>
                <td>{r.toolName}</td>
                <td>
                  <code>{r.pattern}</code>
                </td>
                <td>{r.effect}</td>
                <td>
                  <button type="button" onClick={() => void handleRemoveRule(r)}>
                    Delete
                  </button>
                </td>
              </tr>
            ))
          )}
        </tbody>
      </table>

      <h2>Audit log (latest 200)</h2>
      <div className="row">
        <label>
          Decision{' '}
          <select
            aria-label="Filter audit decision"
            value={auditDecisionFilter}
            onChange={(e) =>
              onAuditFilterChange(e.target.value as 'all' | 'allow' | 'ask' | 'deny', auditQuery)
            }
          >
            <option value="all">All</option>
            <option value="allow">allow</option>
            <option value="ask">ask</option>
            <option value="deny">deny</option>
          </select>
        </label>
        <label>
          Search{' '}
          <input
            type="search"
            aria-label="Filter audit search"
            value={auditQuery}
            onChange={(e) => onAuditFilterChange(auditDecisionFilter, e.target.value)}
            placeholder="Tool, target, or reason…"
          />
        </label>
      </div>
      {auditError && (
        <div className="error-box" role="alert">
          <span>{auditError}</span>{' '}
          <button type="button" onClick={() => void onRefresh()}>
            Retry
          </button>
        </div>
      )}
      <table className="plain-table" data-testid="audit-table">
        <thead>
          <tr>
            <th>Time</th>
            <th>Tool</th>
            <th>Risk</th>
            <th>Target</th>
            <th>Decision</th>
            <th>Reason</th>
          </tr>
        </thead>
        <tbody>
          {auditEntries.length === 0 ? (
            <tr>
              <td colSpan={6}>No matching actions logged.</td>
            </tr>
          ) : (
            auditEntries.map((e) => (
              <tr key={e.id}>
                <td>{e.createdAt.slice(11, 19)}</td>
                <td>{e.toolName}</td>
                <td>{e.riskTier}</td>
                <td>
                  <code>{e.target}</code>
                </td>
                <td>{e.decision}</td>
                <td>{e.reason}</td>
              </tr>
            ))
          )}
        </tbody>
      </table>
      {auditHasMore && (
        <div className="row">
          <button
            type="button"
            data-testid="audit-load-more"
            onClick={() => void onLoadMoreAudit()}
          >
            Load more
          </button>
        </div>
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
