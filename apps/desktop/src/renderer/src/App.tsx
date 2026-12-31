import type { EventMessage, ModelCatalogEntry } from '@athanga/shared';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { CoreStatus } from '../../shared/shell-types.js';
import { ApprovalBanner, type ApprovalItem } from './components/ApprovalBanner.js';
import { ChatPanel } from './components/ChatPanel.js';
import {
  ExtensionsPanel,
  type McpServerItem,
  type PluginItem,
} from './components/ExtensionsPanel.js';
import { KeysApiDetailsPanel, type KeysOverviewData } from './components/KeysApiDetailsPanel.js';
import {
  KeysPanel,
  type GatewayKeyStatus,
  type ProviderSummary,
  type VaultKeyItem,
  type VaultStatusInfo,
} from './components/KeysPanel.js';
import { ModelsPanel, type GatewayConfigData } from './components/ModelsPanel.js';
import {
  PermissionsPanel,
  type AllowEverythingConfigData,
  type AuditLogItem,
  type PermissionRuleItem,
} from './components/PermissionsPanel.js';
import {
  ScopesPanel,
  type ProjectSummaryItem,
  type ScopeRuleData,
} from './components/ScopesPanel.js';
import { RendererRpcClient } from './rpc-client.js';
import { patchById, type ScopeToolEntry } from './settings-utils.js';

type PrimaryView = 'chat' | 'settings';
type SettingsTab =
  'keys' | 'keys-api' | 'models' | 'extensions' | 'scopes' | 'permissions' | 'system';

interface ThreadItem {
  id: string;
  title: string;
  mode: string;
}

function formatStatus(status: CoreStatus): string {
  switch (status.state) {
    case 'starting':
      return 'starting';
    case 'ready':
      return 'ready';
    case 'restarting':
      return `restarting (${status.attempt} of ${status.maxAttempts})`;
    case 'failed':
      return 'failed';
  }
}

function formatEventLine(event: EventMessage): string {
  const payload =
    event.data && typeof event.data === 'object'
      ? JSON.stringify(event.data)
      : String(event.data ?? '');
  return `[#${event.seq}] ${event.type} ${payload}`;
}

export function App() {
  const [view, setView] = useState<PrimaryView>('chat');
  const [settingsTab, setSettingsTab] = useState<SettingsTab>('keys');
  const [status, setStatus] = useState<CoreStatus>({ state: 'starting' });
  const [coreId, setCoreId] = useState<string | null>(null);
  const [portReady, setPortReady] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);

  // Keys, models, and threads data
  const [providers, setProviders] = useState<ProviderSummary[]>([]);
  const [dialects, setDialects] = useState<string[]>([]);
  const [vaultStatus, setVaultStatus] = useState<VaultStatusInfo | null>(null);
  const [vaultKeys, setVaultKeys] = useState<VaultKeyItem[]>([]);
  const [gatewayStatuses, setGatewayStatuses] = useState<GatewayKeyStatus[]>([]);
  const [keysOverview, setKeysOverview] = useState<KeysOverviewData | null>(null);
  const [keysOverviewError, setKeysOverviewError] = useState<string | null>(null);
  const [keysEventTick, setKeysEventTick] = useState(0);
  const [catalog, setCatalog] = useState<ModelCatalogEntry[]>([]);
  const [gatewayConfig, setGatewayConfig] = useState<GatewayConfigData | null>(null);
  const [threads, setThreads] = useState<ThreadItem[]>([]);
  const [latestThreadEvent, setLatestThreadEvent] = useState<EventMessage | null>(null);
  const [pendingApprovals, setPendingApprovals] = useState<ApprovalItem[]>([]);
  const [allowEverything, setAllowEverything] = useState<AllowEverythingConfigData | null>(null);
  const [permissionRules, setPermissionRules] = useState<PermissionRuleItem[]>([]);
  const [auditEntries, setAuditEntries] = useState<AuditLogItem[]>([]);
  const [auditHasMore, setAuditHasMore] = useState(false);
  const [auditNextOffset, setAuditNextOffset] = useState<number | null>(null);
  const [auditDecisionFilter, setAuditDecisionFilter] = useState<'all' | 'allow' | 'ask' | 'deny'>(
    'all',
  );
  const [auditQuery, setAuditQuery] = useState('');
  const [auditError, setAuditError] = useState<string | null>(null);

  // WP-15 Extensions & Scopes state
  const [plugins, setPlugins] = useState<PluginItem[]>([]);
  const [mcpServers, setMcpServers] = useState<McpServerItem[]>([]);
  const [extensionsError, setExtensionsError] = useState<string | null>(null);
  const [projects, setProjects] = useState<ProjectSummaryItem[]>([]);
  const [scopeMode, setScopeMode] = useState<'chat' | 'ide' | 'agent'>('chat');
  const [scopeProjectId, setScopeProjectId] = useState<string | null>(null);
  const [scopeRules, setScopeRules] = useState<ScopeRuleData[]>([]);
  const [resolvedTools, setResolvedTools] = useState<ScopeToolEntry[]>([]);
  const [scopeWarnings, setScopeWarnings] = useState<string[]>([]);
  const [scopesError, setScopesError] = useState<string | null>(null);

  // System test tab state
  const [pingInput, setPingInput] = useState('hello');
  const [pingReply, setPingReply] = useState<string | null>(null);
  const [activeCountdownId, setActiveCountdownId] = useState<string | null>(null);
  const [events, setEvents] = useState<EventMessage[]>([]);
  const [selectedFolder, setSelectedFolder] = useState<string | null>(null);
  const [newThreadTitle, setNewThreadTitle] = useState('');

  const clientRef = useRef<RendererRpcClient | null>(null);

  const fetchAudit = useCallback(
    async (
      client: RendererRpcClient,
      opts: {
        decision: 'all' | 'allow' | 'ask' | 'deny';
        query: string;
        offset: number;
        append: boolean;
      },
    ) => {
      try {
        const res = await client.request<{
          entries: AuditLogItem[];
          hasMore: boolean;
          nextOffset: number | null;
        }>('permissions.listAudit', {
          limit: 200,
          offset: opts.offset,
          ...(opts.decision !== 'all' ? { decision: opts.decision } : {}),
          ...(opts.query.trim().length > 0 ? { query: opts.query.trim() } : {}),
        });
        setAuditEntries((prev) =>
          opts.append ? [...prev, ...res.result.entries] : res.result.entries,
        );
        setAuditHasMore(res.result.hasMore);
        setAuditNextOffset(res.result.nextOffset);
        setAuditError(null);
      } catch (err) {
        setAuditError(
          err && typeof err === 'object' && 'message' in err
            ? String((err as { message: unknown }).message)
            : String(err),
        );
      }
    },
    [],
  );

  const fetchExtensions = useCallback(async (client: RendererRpcClient) => {
    try {
      const [plugRes, mcpRes] = await Promise.all([
        client.request<{ plugins: PluginItem[] }>('plugins.list', {}),
        client.request<{ servers: McpServerItem[] }>('mcp.list', {}),
      ]);
      setPlugins(plugRes.result.plugins);
      setMcpServers(mcpRes.result.servers);
      setExtensionsError(null);
    } catch (err) {
      setExtensionsError(
        err && typeof err === 'object' && 'message' in err
          ? String((err as { message: unknown }).message)
          : String(err),
      );
    }
  }, []);

  const fetchScopes = useCallback(
    async (client: RendererRpcClient, mode: 'chat' | 'ide' | 'agent', projectId: string | null) => {
      try {
        const [projRes, rulesRes, resolveRes] = await Promise.all([
          client.request<{ projects: ProjectSummaryItem[] }>('projects.list', {}),
          client.request<{ rules: ScopeRuleData[] }>('scopes.listRules', {}),
          client.request<{
            tools: ScopeToolEntry[];
            warnings: string[];
          }>('scopes.resolve', { mode, projectId }),
        ]);
        setProjects(projRes.result.projects);
        setScopeRules(rulesRes.result.rules);
        setResolvedTools(resolveRes.result.tools);
        setScopeWarnings(resolveRes.result.warnings);
        setScopesError(null);
      } catch (err) {
        setScopesError(
          err && typeof err === 'object' && 'message' in err
            ? String((err as { message: unknown }).message)
            : String(err),
        );
      }
    },
    [],
  );

  const fetchKeysOverview = useCallback(async (client: RendererRpcClient) => {
    try {
      const res = await client.request<KeysOverviewData>('keys.overview', {});
      setKeysOverview(res.result);
      setKeysOverviewError(null);
    } catch (err) {
      setKeysOverviewError(
        err && typeof err === 'object' && 'message' in err
          ? String((err as { message: unknown }).message)
          : String(err),
      );
    }
  }, []);

  const refreshAll = useCallback(
    async (client: RendererRpcClient) => {
      const [
        provRes,
        statusRes,
        keysRes,
        gwStatusRes,
        catRes,
        cfgRes,
        threadsRes,
        approvalsRes,
        permCfgRes,
        permRulesRes,
      ] = await Promise.all([
        client.request<{ providers: ProviderSummary[]; dialects: string[] }>('providers.list', {}),
        client.request<VaultStatusInfo>('vault.status', {}),
        client.request<{ keys: VaultKeyItem[] }>('vault.list', {}),
        client.request<{ keys: GatewayKeyStatus[] }>('gateway.status', {}),
        client.request<{ models: ModelCatalogEntry[] }>('gateway.catalog', {}),
        client.request<GatewayConfigData>('gateway.getConfig', {}),
        client.request<{ threads: ThreadItem[] }>('threads.list', {}),
        client.request<{ approvals: ApprovalItem[] }>('approvals.list', { status: 'pending' }),
        client.request<{ allowEverything: AllowEverythingConfigData }>('permissions.getConfig', {}),
        client.request<{ rules: PermissionRuleItem[] }>('permissions.listRules', {}),
      ]);

      setProviders(provRes.result.providers);
      setDialects(provRes.result.dialects);
      setVaultStatus(statusRes.result);
      setVaultKeys(keysRes.result.keys);
      setGatewayStatuses(gwStatusRes.result.keys);
      setCatalog(catRes.result.models);
      setGatewayConfig(cfgRes.result);
      setThreads(threadsRes.result.threads);
      setPendingApprovals(approvalsRes.result.approvals);
      setAllowEverything(permCfgRes.result.allowEverything);
      setPermissionRules(permRulesRes.result.rules);

      await Promise.all([
        fetchAudit(client, {
          decision: auditDecisionFilter,
          query: auditQuery,
          offset: 0,
          append: false,
        }),
        fetchExtensions(client),
        fetchScopes(client, scopeMode, scopeProjectId),
        fetchKeysOverview(client),
      ]);
    },
    [
      auditDecisionFilter,
      auditQuery,
      fetchAudit,
      fetchExtensions,
      fetchKeysOverview,
      fetchScopes,
      scopeMode,
      scopeProjectId,
    ],
  );

  const refreshActive = useCallback(async () => {
    if (clientRef.current) {
      await refreshAll(clientRef.current);
    }
  }, [refreshAll]);

  const refreshThreadsOnly = useCallback(async () => {
    if (!clientRef.current) return;
    const threadsRes = await clientRef.current.request<{ threads: ThreadItem[] }>(
      'threads.list',
      {},
    );
    setThreads(threadsRes.result.threads);
  }, []);

  useEffect(() => {
    const shell = window.athangaShell;
    let active = true;

    const client = new RendererRpcClient({
      onReady: ({ coreInstanceId, restarted }) => {
        if (!active) return;
        setCoreId(coreInstanceId);
        setPortReady(true);
        if (restarted) {
          setNotice('CORE_RESTARTED: Core restarted with a new instance ID; sequence reset.');
          setActiveCountdownId(null);
        }
        void client.subscribe('system').catch((err) => {
          setNotice(`Subscribe error: ${JSON.stringify(err)}`);
        });
        void client.subscribe('approvals').catch((err) => {
          setNotice(`Approvals subscribe error: ${JSON.stringify(err)}`);
        });
        void client.subscribe('mcp').catch((err) => {
          setNotice(`MCP subscribe error: ${JSON.stringify(err)}`);
        });
        void client.subscribe('plugins').catch((err) => {
          setNotice(`Plugins subscribe error: ${JSON.stringify(err)}`);
        });
        void client.subscribe('keys').catch((err) => {
          setNotice(`Keys subscribe error: ${JSON.stringify(err)}`);
        });
        void refreshAll(client).catch((err) => {
          setNotice(`Load error: ${JSON.stringify(err)}`);
        });
      },
      onEvent: (event) => {
        if (!active) return;
        // Patch single MCP server or plugin row in place — never refetch whole tables on every event.
        if (event.stream === 'mcp' && event.type === 'state') {
          const payload = event.data as { server?: McpServerItem } | null;
          if (payload?.server) {
            setMcpServers((prev) => patchById(prev, 'upsert', payload.server!));
          }
          return;
        }
        if (event.stream === 'plugins') {
          const payload = event.data as { plugin?: PluginItem; id?: string } | null;
          if (event.type === 'removed' && payload?.id) {
            setPlugins((prev) => patchById(prev, 'remove', payload.id!));
          } else if (payload?.plugin) {
            setPlugins((prev) => patchById(prev, 'upsert', payload.plugin!));
          }
          return;
        }
        if (event.stream === 'keys') {
          setKeysEventTick((t) => t + 1);
          void fetchKeysOverview(client);
          return;
        }
        if (event.stream === 'approvals') {
          void client
            .request<{ approvals: ApprovalItem[] }>('approvals.list', { status: 'pending' })
            .then((res) => setPendingApprovals(res.result.approvals))
            .catch(() => {});
          return;
        }
        if (event.stream.startsWith('thread:')) {
          setLatestThreadEvent(event);
          return;
        }
        setEvents((prev) => [...prev.slice(-49), event]);
        if (event.type === 'done' || event.type === 'cancelled') {
          setActiveCountdownId((current) => {
            const reqId = (event.data as { requestId?: string } | null)?.requestId;
            return reqId && reqId === current ? null : current;
          });
        }
      },
      onReplayGap: (message) => {
        if (!active) return;
        setNotice(`REPLAY_GAP: ${message}`);
      },
    });
    clientRef.current = client;

    const onMessage = (event: MessageEvent) => {
      if (event.source !== window) return;
      if (
        event.data &&
        typeof event.data === 'object' &&
        (event.data as { type?: string }).type === 'athanga:core-port' &&
        event.ports.length > 0
      ) {
        const port = event.ports[0];
        if (port) client.attachPort(port);
      }
    };

    window.addEventListener('message', onMessage);
    const unsubscribe = shell.onCoreStatus((next) => {
      setStatus(next);
      if (next.state === 'restarting' || next.state === 'failed') {
        setPortReady(false);
        client.markCoreRestarting();
      }
      if (next.state === 'ready') {
        void shell.connectCore();
      }
    });

    void shell.getCoreStatus().then((initial) => {
      if (!active) return;
      setStatus(initial);
      if (initial.state === 'ready') {
        void shell.connectCore();
      }
    });

    return () => {
      active = false;
      unsubscribe();
      window.removeEventListener('message', onMessage);
      client.detach();
      clientRef.current = null;
    };
  }, [fetchKeysOverview, refreshAll]);

  const handlePing = async () => {
    const client = clientRef.current;
    if (!client) return;
    try {
      const { result } = await client.request<{
        text: string;
        uptimeMs: number;
        coreInstanceId: string;
      }>('system.ping', { text: pingInput });
      setPingReply(`Pong: "${result.text}" (uptime ${result.uptimeMs} ms)`);
    } catch (err) {
      setPingReply(`Error: ${JSON.stringify(err)}`);
    }
  };

  const handleCountdown = async () => {
    const client = clientRef.current;
    if (!client) return;
    setNotice(null);
    try {
      const { id } = await client.request('system.countdown', { from: 5, intervalMs: 500 });
      setActiveCountdownId(id);
    } catch (err) {
      setNotice(`Countdown error: ${JSON.stringify(err)}`);
    }
  };

  const handleCancel = () => {
    if (activeCountdownId) {
      clientRef.current?.cancel(activeCountdownId);
    }
  };

  const handlePickFolder = async () => {
    const folder = await window.athangaShell.pickFolder();
    setSelectedFolder(folder);
  };

  const handleCreateThread = async () => {
    const client = clientRef.current;
    const title = newThreadTitle.trim();
    if (!client || !title) return;
    try {
      await client.request<ThreadItem>('threads.create', { title });
      setNewThreadTitle('');
      await refreshAll(client);
    } catch (err) {
      setNotice(`Create thread error: ${JSON.stringify(err)}`);
    }
  };

  const handleRenameThread = async (thread: ThreadItem) => {
    const client = clientRef.current;
    if (!client) return;
    const next = window.prompt('Rename thread:', thread.title)?.trim();
    if (!next || next === thread.title) return;
    try {
      await client.request<ThreadItem>('threads.rename', { id: thread.id, title: next });
      await refreshAll(client);
    } catch (err) {
      setNotice(`Rename thread error: ${JSON.stringify(err)}`);
    }
  };

  const handleDeleteThread = async (thread: ThreadItem) => {
    const client = clientRef.current;
    if (!client) return;
    const confirmed = window.confirm(
      `Permanently delete "${thread.title}"? This cannot be undone.`,
    );
    if (!confirmed) return;
    try {
      await client.request('threads.delete', { id: thread.id });
      await refreshAll(client);
    } catch (err) {
      setNotice(`Delete thread error: ${JSON.stringify(err)}`);
    }
  };

  return (
    <div className="shell">
      <nav className="sidebar" aria-label="Main navigation">
        <div className="brand">Athanga</div>
        <button
          type="button"
          className={view === 'chat' ? 'nav-btn active' : 'nav-btn'}
          onClick={() => setView('chat')}
        >
          Chat
        </button>
        <button
          type="button"
          className={view === 'settings' ? 'nav-btn active' : 'nav-btn'}
          onClick={() => setView('settings')}
        >
          Settings
        </button>

        {view === 'settings' && (
          <div className="sub-nav" aria-label="Settings sections">
            <button
              type="button"
              className={settingsTab === 'keys' ? 'nav-btn active' : 'nav-btn'}
              onClick={() => setSettingsTab('keys')}
            >
              Keys &amp; providers
            </button>
            <button
              type="button"
              className={settingsTab === 'keys-api' ? 'nav-btn active' : 'nav-btn'}
              onClick={() => setSettingsTab('keys-api')}
            >
              Keys &amp; API details
            </button>
            <button
              type="button"
              className={settingsTab === 'models' ? 'nav-btn active' : 'nav-btn'}
              onClick={() => setSettingsTab('models')}
            >
              Models
            </button>
            <button
              type="button"
              className={settingsTab === 'extensions' ? 'nav-btn active' : 'nav-btn'}
              onClick={() => setSettingsTab('extensions')}
            >
              Extensions
            </button>
            <button
              type="button"
              className={settingsTab === 'scopes' ? 'nav-btn active' : 'nav-btn'}
              onClick={() => setSettingsTab('scopes')}
            >
              Scopes
            </button>
            <button
              type="button"
              className={settingsTab === 'permissions' ? 'nav-btn active' : 'nav-btn'}
              onClick={() => setSettingsTab('permissions')}
            >
              Permissions
            </button>
            <button
              type="button"
              className={settingsTab === 'system' ? 'nav-btn active' : 'nav-btn'}
              onClick={() => setSettingsTab('system')}
            >
              System test
            </button>
          </div>
        )}

        {pendingApprovals.length > 0 && (
          <div className="note" style={{ padding: '6px 10px' }} data-testid="approvals-nav-count">
            Approvals ({pendingApprovals.length})
          </div>
        )}

        <div className="status-footer">
          <div>
            Core: <strong data-testid="core-status">{formatStatus(status)}</strong>
          </div>
          <div>
            Port: <strong data-testid="port-status">{portReady ? 'connected' : 'waiting'}</strong>
          </div>
          <div>
            ID: <code data-testid="core-id">{coreId ? coreId.slice(0, 8) : '-'}</code>
          </div>
        </div>
      </nav>

      <main className={view === 'chat' ? 'content content-full' : 'content'}>
        {(allowEverything?.directEnabled || allowEverything?.dockerEnabled) && (
          <section
            className="approval-banner"
            role="status"
            aria-label="Allow everything active"
            data-testid="allow-everything-banner"
          >
            <strong>Allow everything is ON</strong> (
            {[
              allowEverything.directEnabled ? 'Direct' : null,
              allowEverything.dockerEnabled ? 'Docker' : null,
            ]
              .filter(Boolean)
              .join(' & ')}
            ) — enabled actions run without asking. Explicit Deny rules still win, and tainted
            network actions still ask (CR-010).
          </section>
        )}

        <ApprovalBanner
          client={clientRef.current}
          approvals={pendingApprovals}
          onAnswered={refreshActive}
          onNotice={setNotice}
        />

        {notice && (
          <section className="notice-box" role="status" data-testid="notice">
            {notice}
          </section>
        )}

        {status.state === 'failed' && (
          <section className="error-box" aria-live="assertive">
            <p>{status.reason}</p>
            <p>Logs: {status.logPath}</p>
          </section>
        )}

        {view === 'chat' && (
          <ChatPanel
            client={clientRef.current}
            portReady={portReady}
            threads={threads}
            catalog={catalog}
            hasKeys={vaultKeys.length > 0}
            latestThreadEvent={latestThreadEvent}
            onRefreshThreads={refreshThreadsOnly}
            onNotice={setNotice}
            onGoToSettings={() => {
              setView('settings');
              setSettingsTab('keys');
            }}
          />
        )}

        {view === 'settings' && settingsTab === 'keys' && (
          <KeysPanel
            client={clientRef.current}
            portReady={portReady}
            providers={providers}
            dialects={dialects}
            vaultStatus={vaultStatus}
            vaultKeys={vaultKeys}
            gatewayStatuses={gatewayStatuses}
            onRefresh={refreshActive}
            onNotice={setNotice}
            onGoToModels={() => setSettingsTab('models')}
          />
        )}

        {view === 'settings' && settingsTab === 'keys-api' && (
          <KeysApiDetailsPanel
            client={clientRef.current}
            overview={keysOverview}
            loadError={keysOverviewError}
            eventTick={keysEventTick}
            onRefreshOverview={async () => {
              if (clientRef.current) {
                await fetchKeysOverview(clientRef.current);
              }
            }}
            onGoToKeys={() => setSettingsTab('keys')}
            onNotice={setNotice}
          />
        )}

        {view === 'settings' && settingsTab === 'models' && (
          <ModelsPanel
            client={clientRef.current}
            catalog={catalog}
            config={gatewayConfig}
            onRefresh={refreshActive}
            onNotice={setNotice}
          />
        )}

        {view === 'settings' && settingsTab === 'extensions' && (
          <ExtensionsPanel
            client={clientRef.current}
            plugins={plugins}
            mcpServers={mcpServers}
            scopeEnabledByServerName={Object.fromEntries(
              mcpServers.map((s) => [
                s.name,
                scopeRules.some(
                  (r) =>
                    r.level === 'global' &&
                    r.targetKind === 'server' &&
                    r.targetId === s.name &&
                    r.setting === 'on',
                ),
              ]),
            )}
            loadError={extensionsError}
            onRefresh={async () => {
              if (clientRef.current) {
                await fetchExtensions(clientRef.current);
                await fetchScopes(clientRef.current, scopeMode, scopeProjectId);
              }
            }}
            onNotice={setNotice}
          />
        )}

        {view === 'settings' && settingsTab === 'scopes' && (
          <ScopesPanel
            client={clientRef.current}
            mode={scopeMode}
            onModeChange={(nextMode) => {
              setScopeMode(nextMode);
              if (clientRef.current) {
                void fetchScopes(clientRef.current, nextMode, scopeProjectId);
              }
            }}
            projects={projects}
            selectedProjectId={scopeProjectId}
            onProjectChange={(nextProjId) => {
              setScopeProjectId(nextProjId);
              if (clientRef.current) {
                void fetchScopes(clientRef.current, scopeMode, nextProjId);
              }
            }}
            plugins={plugins.map((p) => ({
              id: p.id,
              name: p.name,
              description: p.description,
            }))}
            servers={mcpServers.map((s) => ({
              id: s.id,
              name: s.name,
              source: s.source,
              approved: s.approved,
            }))}
            resolvedTools={resolvedTools}
            rules={scopeRules}
            warnings={scopeWarnings}
            loadError={scopesError}
            onRefresh={async () => {
              if (clientRef.current) {
                await fetchScopes(clientRef.current, scopeMode, scopeProjectId);
              }
            }}
          />
        )}

        {view === 'settings' && settingsTab === 'permissions' && (
          <PermissionsPanel
            client={clientRef.current}
            allowEverything={allowEverything}
            rules={permissionRules}
            auditEntries={auditEntries}
            auditHasMore={auditHasMore}
            auditDecisionFilter={auditDecisionFilter}
            auditQuery={auditQuery}
            auditError={auditError}
            onAuditFilterChange={(decision, query) => {
              setAuditDecisionFilter(decision);
              setAuditQuery(query);
              if (clientRef.current) {
                void fetchAudit(clientRef.current, { decision, query, offset: 0, append: false });
              }
            }}
            onLoadMoreAudit={async () => {
              if (clientRef.current && auditNextOffset !== null) {
                await fetchAudit(clientRef.current, {
                  decision: auditDecisionFilter,
                  query: auditQuery,
                  offset: auditNextOffset,
                  append: true,
                });
              }
            }}
            onRefresh={refreshActive}
            onNotice={setNotice}
          />
        )}

        {view === 'settings' && settingsTab === 'system' && (
          <section>
            <h1>System test</h1>
            <div className="actions">
              <input
                type="text"
                value={pingInput}
                onChange={(e) => setPingInput(e.target.value)}
                aria-label="Ping text"
              />
              <button type="button" onClick={() => void handlePing()} disabled={!portReady}>
                Ping
              </button>
              <button type="button" onClick={() => void handleCountdown()} disabled={!portReady}>
                Countdown
              </button>
              <button type="button" onClick={handleCancel} disabled={!activeCountdownId}>
                Cancel
              </button>
              <button type="button" onClick={() => void handlePickFolder()}>
                Pick folder
              </button>
            </div>
            {pingReply && <p data-testid="ping-reply">{pingReply}</p>}
            {selectedFolder && <p>Selected folder: {selectedFolder}</p>}

            <h2>Threads</h2>
            <div className="actions">
              <input
                type="text"
                value={newThreadTitle}
                onChange={(e) => setNewThreadTitle(e.target.value)}
                placeholder="New thread title"
                aria-label="New thread title"
              />
              <button
                type="button"
                onClick={() => void handleCreateThread()}
                disabled={!portReady || newThreadTitle.trim().length === 0}
              >
                Create thread
              </button>
            </div>
            <ul className="event-list" data-testid="thread-list">
              {threads.length === 0 ? (
                <li>No threads saved.</li>
              ) : (
                threads.map((thread) => (
                  <li key={thread.id} data-thread-title={thread.title}>
                    <span>{thread.title}</span>{' '}
                    <button type="button" onClick={() => void handleRenameThread(thread)}>
                      Rename
                    </button>{' '}
                    <button type="button" onClick={() => void handleDeleteThread(thread)}>
                      Delete
                    </button>
                  </li>
                ))
              )}
            </ul>

            <h2>Events</h2>
            <ul className="event-list" data-testid="event-list">
              {events.length === 0 ? (
                <li>No events yet.</li>
              ) : (
                events.map((event) => (
                  <li key={`${event.stream}-${event.seq}`}>{formatEventLine(event)}</li>
                ))
              )}
            </ul>
          </section>
        )}
      </main>
    </div>
  );
}
