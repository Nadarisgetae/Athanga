import { useCallback, useEffect, useState } from 'react';
import type { RendererRpcClient } from '../rpc-client.js';
import { TEXT_CAPS, clampPlainText } from '../settings-utils.js';

export type KeyLimitDimension = 'requests' | 'tokens_in' | 'tokens_out' | 'tokens_total' | 'money';
export type KeyLimitWindow = 'minute' | 'hour' | 'day' | 'month';
export type KeyTierValue = 'free' | 'paid' | 'unknown';
export type KeyLimitSource = 'provider_live' | 'provider_endpoint' | 'counted' | 'user' | 'unknown';

export interface ManualLimitOverrideItem {
  model: string;
  dimension: KeyLimitDimension;
  window: KeyLimitWindow;
  limit: number;
}

export interface LimitBucketItem {
  scopeType: 'key' | 'group';
  scopeId: string;
  providerId: string;
  model: string;
  dimension: KeyLimitDimension;
  window: KeyLimitWindow;
  windowKind: 'rolling' | 'fixed';
  resetRule: 'header' | 'utc_midnight' | 'pacific_midnight' | 'rolling';
  limit: number | null;
  used: number;
  remaining: number | null;
  resetsAt: string | null;
  source: KeyLimitSource;
  readAt: string | null;
  drift: number | null;
  inferredWindow?: boolean;
}

export interface TrafficSummaryItem {
  requests: number;
  tokensIn: number;
  tokensOut: number;
  estimatedCount: number;
}

export interface HourlyTrafficItem extends TrafficSummaryItem {
  hourIso: string;
}

export interface ModelCapacityItem {
  model: string;
  name: string;
  access: 'free' | 'paid' | 'mixed' | 'unknown';
  contextTokens: number;
  rpmLeft: number | null;
  tpmLeft: number | null;
  tpdLeft: number | null;
  todayTokensIn: number;
  todayTokensOut: number;
  todayRequests: number;
}

export interface KeySummaryItem {
  id: string;
  providerId: string;
  label: string;
  last4: string;
  order: number;
  enabled: boolean;
  addedAt: string;
  groupId: string | null;
  groupLabel: string | null;
  tier: KeyTierValue;
  status: string;
  leftNowLabel: string;
  numbersFrom: string;
  requestsRunning: number;
  lastUsedAt: string | null;
  lastError: string | null;
}

export interface ProposedGroupItem {
  groupId: string;
  label: string;
  keyIds: string[];
  reason: string;
}

export interface ProviderOverviewItem {
  providerId: string;
  name: string;
  source: 'builtin' | 'custom';
  baseUrl: string;
  termsUrl: string | null;
  limitProfile: 'groq' | 'openai' | 'anthropic' | 'openrouter' | 'gemini' | 'custom';
  activeKeys: number;
  totalKeys: number;
  leftNowLabel: string;
  status: string;
  requestsLastHour: number;
  keys: KeySummaryItem[];
  proposedGroups: ProposedGroupItem[];
}

export interface KeysOverviewData {
  activeKeys: number;
  totalKeys: number;
  providersCount: number;
  requestsLastHour: number;
  freeModelsOnly: boolean;
  providers: ProviderOverviewItem[];
}

export interface KeyDetailsData {
  key: KeySummaryItem;
  providerName: string;
  termsUrl: string | null;
  limitProfile: 'groq' | 'openai' | 'anthropic' | 'openrouter' | 'gemini' | 'custom';
  groupMembers: Array<{ id: string; label: string; last4: string }>;
  buckets: LimitBucketItem[];
  trafficLastHour: TrafficSummaryItem;
  trafficToday: TrafficSummaryItem;
  trafficAutocompleteToday: TrafficSummaryItem;
  hourlyLast24h: HourlyTrafficItem[];
  modelsAvailable: number;
  modelsFree: number;
  models: ModelCapacityItem[];
  manualOverrides: ManualLimitOverrideItem[];
  lastReadAt: string | null;
}

export interface KeysApiDetailsPanelProps {
  client: RendererRpcClient | null;
  overview: KeysOverviewData | null;
  loadError: string | null;
  onRefreshOverview: () => Promise<void>;
  onGoToKeys: () => void;
  onNotice: (msg: string) => void;
  eventTick?: number;
  /** Test-only overrides so `renderToStaticMarkup` can inspect all 3 levels cleanly. */
  initialProviderId?: string | null;
  initialKeyId?: string | null;
  initialDetails?: KeyDetailsData | null;
  initialOpenDialog?: 'limits' | 'tier' | 'group' | null;
}

const OPENROUTER_POLL_MS = 5 * 60_000;

function formatErr(err: unknown): string {
  if (err && typeof err === 'object' && 'message' in err) {
    return String((err as { message: unknown }).message);
  }
  return String(err);
}

function formatSourceLabel(source: KeyLimitSource): string {
  switch (source) {
    case 'provider_live':
      return 'provider, live';
    case 'provider_endpoint':
      return 'provider, checked';
    case 'counted':
      return 'counted by Athanga';
    case 'user':
      return 'set by you';
    case 'unknown':
      return 'unknown';
  }
}

function formatTrafficCount(row: TrafficSummaryItem): string {
  const prefix = row.estimatedCount > 0 ? '~' : '';
  return `${prefix}${row.requests}`;
}

function formatIsoShort(iso: string | null): string {
  if (!iso) return '-';
  return iso.replace('T', ' ').slice(0, 16);
}

function formatNum(value: number | null, estimated = false): string {
  if (value === null) return '-';
  return `${estimated ? '~' : ''}${value}`;
}

/**
 * Plain black-and-white 3-level Keys & API details panel (`AC-1`, Checkpoint B).
 * Status is always shown in plain words. No charts (v1 plain 24 h hourly table).
 * Never displays full saved API keys — only `..last4`.
 */
export function KeysApiDetailsPanel({
  client,
  overview,
  loadError,
  onRefreshOverview,
  onGoToKeys,
  onNotice,
  eventTick = 0,
  initialProviderId = null,
  initialKeyId = null,
  initialDetails = null,
  initialOpenDialog = null,
}: KeysApiDetailsPanelProps) {
  const [selectedProviderId, setSelectedProviderId] = useState<string | null>(initialProviderId);
  const [selectedKeyId, setSelectedKeyId] = useState<string | null>(initialKeyId);
  const [details, setDetails] = useState<KeyDetailsData | null>(initialDetails);
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [openDialog, setOpenDialog] = useState<'limits' | 'tier' | 'group' | null>(
    initialOpenDialog,
  );

  // Dialog form state
  const [draftOverrides, setDraftOverrides] = useState<ManualLimitOverrideItem[]>(
    initialDetails?.manualOverrides ?? [],
  );
  const [draftTier, setDraftTier] = useState<KeyTierValue>(initialDetails?.key.tier ?? 'unknown');
  const [draftGroupId, setDraftGroupId] = useState<string>(initialDetails?.key.groupId ?? '');
  const [draftNewGroupLabel, setDraftNewGroupLabel] = useState('');

  const loadKeyDetails = useCallback(
    async (keyId: string) => {
      if (!client) return;
      setActionError(null);
      try {
        const res = await client.request<KeyDetailsData>('keys.details', { keyId });
        setDetails(res.result);
        setDraftOverrides(res.result.manualOverrides);
        setDraftTier(res.result.key.tier);
        setDraftGroupId(res.result.key.groupId ?? '');
      } catch (err) {
        setActionError(clampPlainText(formatErr(err), TEXT_CAPS.error));
      }
    },
    [client],
  );

  // Re-read selected key details on live `keys` stream events.
  useEffect(() => {
    if (eventTick > 0 && selectedKeyId && client) {
      void loadKeyDetails(selectedKeyId);
    }
  }, [eventTick, selectedKeyId, client, loadKeyDetails]);

  // Q3: Poll OpenRouter GET /api/v1/key every 5 minutes while this page is open.
  useEffect(() => {
    if (!client || !overview) return;
    const activeOpenRouterIds = overview.providers
      .filter((p) => p.providerId.toLowerCase() === 'openrouter')
      .flatMap((p) => p.keys)
      .filter((k) => k.enabled)
      .map((k) => k.id);
    if (activeOpenRouterIds.length === 0) return;

    const timer = window.setInterval(() => {
      for (const keyId of activeOpenRouterIds) {
        void client.request('keys.refresh', { keyId }).catch(() => {});
      }
    }, OPENROUTER_POLL_MS);

    return () => window.clearInterval(timer);
  }, [client, overview]);

  const handleToggleFreeOnly = async (enabled: boolean) => {
    if (!client) return;
    setBusy(true);
    setActionError(null);
    try {
      await client.request('keys.setFreeOnly', { enabled });
      await onRefreshOverview();
      onNotice(enabled ? 'Use free models only: ON' : 'Use free models only: OFF');
    } catch (err) {
      setActionError(clampPlainText(formatErr(err), TEXT_CAPS.error));
    } finally {
      setBusy(false);
    }
  };

  const handleRefreshAll = async () => {
    if (!client) return;
    setBusy(true);
    setActionError(null);
    try {
      const orKeys =
        overview?.providers
          .filter((p) => p.providerId.toLowerCase() === 'openrouter')
          .flatMap((p) => p.keys)
          .filter((k) => k.enabled) ?? [];
      for (const k of orKeys) {
        await client.request('keys.refresh', { keyId: k.id });
      }
      await onRefreshOverview();
      if (selectedKeyId) {
        await loadKeyDetails(selectedKeyId);
      }
    } catch (err) {
      setActionError(clampPlainText(formatErr(err), TEXT_CAPS.error));
    } finally {
      setBusy(false);
    }
  };

  const handleRefreshKey = async (keyId: string) => {
    if (!client) return;
    setBusy(true);
    setActionError(null);
    try {
      const res = await client.request<{
        refreshed: boolean;
        message?: string;
        details: KeyDetailsData;
      }>('keys.refresh', { keyId });
      setDetails(res.result.details);
      if (res.result.message) {
        onNotice(res.result.message);
      }
      await onRefreshOverview();
    } catch (err) {
      setActionError(clampPlainText(formatErr(err), TEXT_CAPS.error));
    } finally {
      setBusy(false);
    }
  };

  const handleConfirmGroup = async (group: ProposedGroupItem, accept: boolean) => {
    if (!client) return;
    setBusy(true);
    setActionError(null);
    try {
      await client.request('keys.confirmGroup', {
        groupId: group.groupId,
        accept,
        ...(accept ? { keyIds: group.keyIds } : {}),
      });
      await onRefreshOverview();
      if (selectedKeyId) await loadKeyDetails(selectedKeyId);
    } catch (err) {
      setActionError(clampPlainText(formatErr(err), TEXT_CAPS.error));
    } finally {
      setBusy(false);
    }
  };

  const handleRefreshModels = async (providerId: string, keyId?: string) => {
    if (!client) return;
    setBusy(true);
    setActionError(null);
    try {
      const res = await client.request<{
        ok: boolean;
        count: number;
        freeCount: number;
        error?: string;
      }>('keys.refreshModels', { providerId, ...(keyId ? { keyId } : {}) });
      if (res.result.ok) {
        onNotice(`Models refreshed: ${res.result.count} total, ${res.result.freeCount} free.`);
      } else if (res.result.error) {
        setActionError(clampPlainText(res.result.error, TEXT_CAPS.error));
      }
      await onRefreshOverview();
      if (selectedKeyId) await loadKeyDetails(selectedKeyId);
    } catch (err) {
      setActionError(clampPlainText(formatErr(err), TEXT_CAPS.error));
    } finally {
      setBusy(false);
    }
  };

  const handleSaveLimits = async () => {
    if (!client || !selectedKeyId) return;
    setBusy(true);
    setActionError(null);
    try {
      const cleaned = draftOverrides
        .filter((o) => o.model.trim().length > 0 && Number.isFinite(o.limit) && o.limit >= 0)
        .map((o) => ({ ...o, model: o.model.trim() }));
      const res = await client.request<KeyDetailsData>('keys.setLimits', {
        keyId: selectedKeyId,
        overrides: cleaned,
      });
      setDetails(res.result);
      setOpenDialog(null);
      await onRefreshOverview();
    } catch (err) {
      setActionError(clampPlainText(formatErr(err), TEXT_CAPS.error));
    } finally {
      setBusy(false);
    }
  };

  const handleSaveTier = async () => {
    if (!client || !selectedKeyId) return;
    setBusy(true);
    setActionError(null);
    try {
      const res = await client.request<KeyDetailsData>('keys.setTier', {
        keyId: selectedKeyId,
        tier: draftTier,
      });
      setDetails(res.result);
      setOpenDialog(null);
      await onRefreshOverview();
    } catch (err) {
      setActionError(clampPlainText(formatErr(err), TEXT_CAPS.error));
    } finally {
      setBusy(false);
    }
  };

  const handleSaveGroup = async () => {
    if (!client || !selectedKeyId) return;
    setBusy(true);
    setActionError(null);
    try {
      const newLabel = draftNewGroupLabel.trim();
      const res = await client.request<KeyDetailsData>('keys.setGroup', {
        keyId: selectedKeyId,
        ...(newLabel.length > 0 ? { newGroupLabel: newLabel } : { groupId: draftGroupId || null }),
      });
      setDetails(res.result);
      setDraftNewGroupLabel('');
      setOpenDialog(null);
      await onRefreshOverview();
    } catch (err) {
      setActionError(clampPlainText(formatErr(err), TEXT_CAPS.error));
    } finally {
      setBusy(false);
    }
  };

  const selectedProvider =
    overview?.providers.find((p) => p.providerId === selectedProviderId) ?? null;

  // Level 3: Key Details view
  if (selectedKeyId && details) {
    const k = details.key;
    const sortedBuckets = [...details.buckets].sort((a, b) => {
      if (a.remaining === null && b.remaining === null) return 0;
      if (a.remaining === null) return 1;
      if (b.remaining === null) return -1;
      return a.remaining - b.remaining;
    });
    const availableGroups = new Map<string, string>();
    for (const pk of selectedProvider?.keys ?? []) {
      if (pk.groupId && pk.groupLabel) {
        availableGroups.set(pk.groupId, pk.groupLabel);
      }
    }

    return (
      <section className="panel" aria-label="Key API details" data-testid="keys-api-level-3">
        <div className="row">
          <button
            type="button"
            onClick={() => {
              setSelectedKeyId(null);
              setDetails(null);
              setOpenDialog(null);
            }}
          >
            Back to {clampPlainText(details.providerName, TEXT_CAPS.name)}
          </button>
          <button
            type="button"
            onClick={() => {
              setSelectedKeyId(null);
              setSelectedProviderId(null);
              setDetails(null);
              setOpenDialog(null);
            }}
          >
            All providers
          </button>
        </div>

        <h1>
          {clampPlainText(k.label, TEXT_CAPS.name)} (..{k.last4})
        </h1>
        <p className="note">
          Provider: <strong>{clampPlainText(details.providerName, TEXT_CAPS.name)}</strong>{' '}
          (profile: <code>{details.limitProfile}</code>) | Status: <strong>{k.status}</strong> |
          Tier: <strong>{k.tier}</strong> | Running now: <strong>{k.requestsRunning}</strong> | Last
          read: {formatIsoShort(details.lastReadAt)}
        </p>

        {details.groupMembers.length > 0 && (
          <div className="box" data-testid="key-group-banner">
            <strong>Shared limit group:</strong>{' '}
            {clampPlainText(k.groupLabel ?? k.groupId ?? 'group', TEXT_CAPS.name)} (
            {details.groupMembers
              .map((m) => `${clampPlainText(m.label, TEXT_CAPS.name)} (..${m.last4})`)
              .join(', ')}
            ) — counted once toward provider capacity.
          </div>
        )}

        {k.lastError && (
          <div className="error-box" role="alert">
            Last error: {clampPlainText(k.lastError, TEXT_CAPS.error)}
          </div>
        )}
        {actionError && (
          <div className="error-box" role="alert">
            {actionError}
          </div>
        )}

        <div className="actions">
          <button
            type="button"
            disabled={!client || busy}
            onClick={() => void handleRefreshKey(k.id)}
          >
            Refresh now
          </button>
          <button
            type="button"
            onClick={() => {
              setDraftOverrides([...details.manualOverrides]);
              setOpenDialog(openDialog === 'limits' ? null : 'limits');
            }}
          >
            Edit limits
          </button>
          <button
            type="button"
            onClick={() => {
              setDraftTier(k.tier);
              setOpenDialog(openDialog === 'tier' ? null : 'tier');
            }}
          >
            Set tier
          </button>
          <button
            type="button"
            onClick={() => {
              setDraftGroupId(k.groupId ?? '');
              setDraftNewGroupLabel('');
              setOpenDialog(openDialog === 'group' ? null : 'group');
            }}
          >
            Change group
          </button>
          <button
            type="button"
            disabled={!client || busy}
            onClick={() => void handleRefreshModels(k.providerId, k.id)}
          >
            Refresh models
          </button>
        </div>

        {openDialog === 'limits' && (
          <div className="form-box" data-testid="dialog-edit-limits">
            <h2>Edit manual limits (Set by you)</h2>
            <p className="note">
              Provider-reported numbers always take priority when present. Use <code>*</code> for
              key-wide limits.
            </p>
            {draftOverrides.length === 0 && <p className="note">No manual limits set yet.</p>}
            {draftOverrides.map((ov, idx) => (
              <div className="form-row" key={idx}>
                <input
                  type="text"
                  value={ov.model}
                  aria-label={`Override model ${idx + 1}`}
                  placeholder="* or model-id"
                  onChange={(e) => {
                    const next = [...draftOverrides];
                    next[idx] = { ...ov, model: e.target.value };
                    setDraftOverrides(next);
                  }}
                />
                <select
                  aria-label={`Override dimension ${idx + 1}`}
                  value={ov.dimension}
                  onChange={(e) => {
                    const next = [...draftOverrides];
                    next[idx] = { ...ov, dimension: e.target.value as KeyLimitDimension };
                    setDraftOverrides(next);
                  }}
                >
                  <option value="requests">requests</option>
                  <option value="tokens_in">tokens_in</option>
                  <option value="tokens_out">tokens_out</option>
                  <option value="tokens_total">tokens_total</option>
                  <option value="money">money</option>
                </select>
                <select
                  aria-label={`Override window ${idx + 1}`}
                  value={ov.window}
                  onChange={(e) => {
                    const next = [...draftOverrides];
                    next[idx] = { ...ov, window: e.target.value as KeyLimitWindow };
                    setDraftOverrides(next);
                  }}
                >
                  <option value="minute">minute</option>
                  <option value="hour">hour</option>
                  <option value="day">day</option>
                  <option value="month">month</option>
                </select>
                <input
                  type="number"
                  min={0}
                  value={ov.limit}
                  aria-label={`Override limit ${idx + 1}`}
                  onChange={(e) => {
                    const next = [...draftOverrides];
                    next[idx] = { ...ov, limit: Number(e.target.value) };
                    setDraftOverrides(next);
                  }}
                />
                <button
                  type="button"
                  onClick={() => setDraftOverrides(draftOverrides.filter((_, i) => i !== idx))}
                >
                  Remove
                </button>
              </div>
            ))}
            <div className="actions">
              <button
                type="button"
                onClick={() =>
                  setDraftOverrides([
                    ...draftOverrides,
                    { model: '*', dimension: 'requests', window: 'day', limit: 100 },
                  ])
                }
              >
                Add row
              </button>
              <button
                type="button"
                disabled={!client || busy}
                onClick={() => void handleSaveLimits()}
              >
                Save limits
              </button>
              <button type="button" onClick={() => setOpenDialog(null)}>
                Cancel
              </button>
            </div>
          </div>
        )}

        {openDialog === 'tier' && (
          <div className="form-box" data-testid="dialog-set-tier">
            <h2>Set key tier</h2>
            <div className="form-row">
              <label>
                Tier{' '}
                <select
                  value={draftTier}
                  onChange={(e) => setDraftTier(e.target.value as KeyTierValue)}
                >
                  <option value="unknown">unknown</option>
                  <option value="free">free</option>
                  <option value="paid">paid</option>
                </select>
              </label>
              <button
                type="button"
                disabled={!client || busy}
                onClick={() => void handleSaveTier()}
              >
                Save tier
              </button>
              <button type="button" onClick={() => setOpenDialog(null)}>
                Cancel
              </button>
            </div>
          </div>
        )}

        {openDialog === 'group' && (
          <div className="form-box" data-testid="dialog-change-group">
            <h2>Change shared limit group</h2>
            <p className="note">
              Keys in the same organization or account share one quota and are counted once.
            </p>
            <div className="form-row">
              <label>
                Existing group{' '}
                <select value={draftGroupId} onChange={(e) => setDraftGroupId(e.target.value)}>
                  <option value="">(Standalone — no group)</option>
                  {[...availableGroups.entries()].map(([id, label]) => (
                    <option key={id} value={id}>
                      {clampPlainText(label, TEXT_CAPS.name)}
                    </option>
                  ))}
                </select>
              </label>
            </div>
            <div className="form-row">
              <label>
                Or create new group{' '}
                <input
                  type="text"
                  value={draftNewGroupLabel}
                  placeholder="e.g. Work org"
                  onChange={(e) => setDraftNewGroupLabel(e.target.value)}
                />
              </label>
            </div>
            <div className="actions">
              <button
                type="button"
                disabled={!client || busy}
                onClick={() => void handleSaveGroup()}
              >
                Save group
              </button>
              <button type="button" onClick={() => setOpenDialog(null)}>
                Cancel
              </button>
            </div>
          </div>
        )}

        <h2>Limits (tightest first)</h2>
        {sortedBuckets.length === 0 ? (
          <p className="note">
            No limit known yet. Traffic is still counted below. Use Edit limits to enter limits
            manually.
          </p>
        ) : (
          <table className="data-table">
            <thead>
              <tr>
                <th>Scope</th>
                <th>Model</th>
                <th>What</th>
                <th>Window</th>
                <th>Limit</th>
                <th>Used</th>
                <th>Left</th>
                <th>Resets at (UTC)</th>
                <th>From</th>
                <th>Drift</th>
              </tr>
            </thead>
            <tbody>
              {sortedBuckets.map((b, idx) => (
                <tr key={`${b.scopeType}-${b.model}-${b.dimension}-${b.window}-${idx}`}>
                  <td>{b.scopeType}</td>
                  <td>{clampPlainText(b.model, TEXT_CAPS.name)}</td>
                  <td>{b.dimension}</td>
                  <td>
                    {b.window} ({b.windowKind})
                  </td>
                  <td>{formatNum(b.limit)}</td>
                  <td>{formatNum(b.used, b.source === 'counted')}</td>
                  <td>{formatNum(b.remaining, b.source === 'counted')}</td>
                  <td>{formatIsoShort(b.resetsAt)}</td>
                  <td>{formatSourceLabel(b.source)}</td>
                  <td>{b.drift === null ? '-' : b.drift}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}

        <h2>Traffic summary</h2>
        <table className="data-table">
          <thead>
            <tr>
              <th>Period</th>
              <th>Requests</th>
              <th>Tokens in</th>
              <th>Tokens out</th>
              <th>Estimated rows</th>
            </tr>
          </thead>
          <tbody>
            <tr>
              <td>Last hour</td>
              <td>{formatTrafficCount(details.trafficLastHour)}</td>
              <td>{details.trafficLastHour.tokensIn}</td>
              <td>{details.trafficLastHour.tokensOut}</td>
              <td>{details.trafficLastHour.estimatedCount}</td>
            </tr>
            <tr>
              <td>Today</td>
              <td>{formatTrafficCount(details.trafficToday)}</td>
              <td>{details.trafficToday.tokensIn}</td>
              <td>{details.trafficToday.tokensOut}</td>
              <td>{details.trafficToday.estimatedCount}</td>
            </tr>
            <tr>
              <td>Autocomplete today</td>
              <td>{formatTrafficCount(details.trafficAutocompleteToday)}</td>
              <td>{details.trafficAutocompleteToday.tokensIn}</td>
              <td>{details.trafficAutocompleteToday.tokensOut}</td>
              <td>{details.trafficAutocompleteToday.estimatedCount}</td>
            </tr>
          </tbody>
        </table>

        <h2>Last 24 hours by hour (UTC)</h2>
        <table className="data-table" data-testid="hourly-24h-table">
          <thead>
            <tr>
              <th>Hour</th>
              <th>Requests</th>
              <th>Tokens in</th>
              <th>Tokens out</th>
              <th>Estimated</th>
            </tr>
          </thead>
          <tbody>
            {details.hourlyLast24h.map((row) => (
              <tr key={row.hourIso}>
                <td>{formatIsoShort(row.hourIso)}</td>
                <td>{row.requests}</td>
                <td>{row.tokensIn}</td>
                <td>{row.tokensOut}</td>
                <td>{row.estimatedCount}</td>
              </tr>
            ))}
          </tbody>
        </table>

        <h2>
          Models ({details.modelsAvailable} available, {details.modelsFree} free)
        </h2>
        {details.models.length === 0 ? (
          <p className="note">No models listed for this provider. Try Refresh models.</p>
        ) : (
          <table className="data-table">
            <thead>
              <tr>
                <th>Model</th>
                <th>Access</th>
                <th>Context</th>
                <th>RPM left</th>
                <th>TPM left</th>
                <th>TPD left</th>
                <th>Today reqs</th>
                <th>Today in</th>
                <th>Today out</th>
              </tr>
            </thead>
            <tbody>
              {details.models.map((m) => (
                <tr key={m.model}>
                  <td>{clampPlainText(m.name || m.model, TEXT_CAPS.name)}</td>
                  <td>{m.access}</td>
                  <td>{m.contextTokens}</td>
                  <td>{formatNum(m.rpmLeft)}</td>
                  <td>{formatNum(m.tpmLeft)}</td>
                  <td>{formatNum(m.tpdLeft)}</td>
                  <td>{m.todayRequests}</td>
                  <td>{m.todayTokensIn}</td>
                  <td>{m.todayTokensOut}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>
    );
  }

  // Level 2: Provider Open
  if (selectedProvider) {
    return (
      <section className="panel" aria-label="Provider API details" data-testid="keys-api-level-2">
        <div className="row">
          <button
            type="button"
            onClick={() => {
              setSelectedProviderId(null);
              setSelectedKeyId(null);
              setDetails(null);
            }}
          >
            Back to providers
          </button>
          <button type="button" onClick={onGoToKeys}>
            Add key
          </button>
          <button
            type="button"
            disabled={!client || busy}
            onClick={() => void handleRefreshModels(selectedProvider.providerId)}
          >
            Refresh models
          </button>
        </div>

        <h1>{clampPlainText(selectedProvider.name, TEXT_CAPS.name)}</h1>
        <p className="note">
          Profile: <code>{selectedProvider.limitProfile}</code> | Active keys:{' '}
          <strong>
            {selectedProvider.activeKeys} / {selectedProvider.totalKeys}
          </strong>{' '}
          | Left now: <strong>{selectedProvider.leftNowLabel}</strong> | Status:{' '}
          <strong>{selectedProvider.status}</strong>
          {selectedProvider.termsUrl ? ` | Terms: ${selectedProvider.termsUrl}` : ''}
        </p>

        {actionError && (
          <div className="error-box" role="alert">
            {actionError}
          </div>
        )}

        {selectedProvider.proposedGroups.map((g) => (
          <div className="box" key={g.groupId} data-testid={`proposed-group-${g.groupId}`}>
            <strong>Proposed shared group:</strong> {clampPlainText(g.label, TEXT_CAPS.name)} —{' '}
            {clampPlainText(g.reason, TEXT_CAPS.description)} ({g.keyIds.length} keys){' '}
            <button
              type="button"
              disabled={!client || busy}
              onClick={() => void handleConfirmGroup(g, true)}
            >
              Confirm group
            </button>{' '}
            <button
              type="button"
              disabled={!client || busy}
              onClick={() => void handleConfirmGroup(g, false)}
            >
              Decline
            </button>
          </div>
        ))}

        {selectedProvider.keys.length === 0 ? (
          <p className="note">No keys added for this provider yet. Use Add key to add one.</p>
        ) : (
          <table className="data-table">
            <thead>
              <tr>
                <th>#</th>
                <th>Label</th>
                <th>Last 4</th>
                <th>Added</th>
                <th>Group</th>
                <th>Tier</th>
                <th>Status</th>
                <th>Left now</th>
                <th>Numbers from</th>
                <th>Running</th>
                <th>Action</th>
              </tr>
            </thead>
            <tbody>
              {selectedProvider.keys.map((k) => (
                <tr key={k.id}>
                  <td>{k.order + 1}</td>
                  <td>{clampPlainText(k.label, TEXT_CAPS.name)}</td>
                  <td>..{k.last4}</td>
                  <td>{formatIsoShort(k.addedAt)}</td>
                  <td>{k.groupLabel ? clampPlainText(k.groupLabel, TEXT_CAPS.name) : '-'}</td>
                  <td>{k.tier}</td>
                  <td>{k.status}</td>
                  <td>{k.leftNowLabel}</td>
                  <td>{k.numbersFrom}</td>
                  <td>{k.requestsRunning}</td>
                  <td>
                    <button
                      type="button"
                      onClick={() => {
                        setSelectedKeyId(k.id);
                        void loadKeyDetails(k.id);
                      }}
                    >
                      Open
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>
    );
  }

  // Level 1: Providers overview
  return (
    <section className="panel" aria-label="Keys and API details" data-testid="keys-api-level-1">
      <h1>Keys &amp; API details</h1>
      <p className="note">
        Live capacity, resets, traffic, and model availability per provider and key. OpenRouter keys
        refresh every 5 minutes while this page is open. Status is shown in words only.
      </p>

      {loadError && (
        <div className="error-box" role="alert">
          {clampPlainText(loadError, TEXT_CAPS.error)}{' '}
          <button type="button" onClick={() => void onRefreshOverview()}>
            Retry
          </button>
        </div>
      )}
      {actionError && (
        <div className="error-box" role="alert">
          {actionError}
        </div>
      )}

      {!overview ? (
        <p className="note">Loading API details...</p>
      ) : (
        <>
          <div className="box">
            <strong>
              Active keys: {overview.activeKeys} / {overview.totalKeys}
            </strong>{' '}
            | Providers: <strong>{overview.providersCount}</strong> | Requests last hour:{' '}
            <strong>{overview.requestsLastHour}</strong>
          </div>

          <div className="actions">
            <label>
              <input
                type="checkbox"
                checked={overview.freeModelsOnly}
                disabled={!client || busy}
                onChange={(e) => void handleToggleFreeOnly(e.target.checked)}
              />{' '}
              Use free models only
            </label>
            <button
              type="button"
              disabled={!client || busy}
              onClick={() => void handleRefreshAll()}
            >
              Refresh all
            </button>
            <button type="button" onClick={onGoToKeys}>
              Add key
            </button>
          </div>

          {overview.providers.length === 0 ? (
            <p className="note">No providers configured yet.</p>
          ) : (
            <table className="data-table">
              <thead>
                <tr>
                  <th>Provider</th>
                  <th>Profile</th>
                  <th>Active keys</th>
                  <th>Left now</th>
                  <th>Status</th>
                  <th>Reqs (1h)</th>
                  <th>Action</th>
                </tr>
              </thead>
              <tbody>
                {overview.providers.map((p) => (
                  <tr key={p.providerId}>
                    <td>
                      {clampPlainText(p.name, TEXT_CAPS.name)}
                      {p.proposedGroups.length > 0 && (
                        <>
                          {' '}
                          <span className="status-tag">
                            {p.proposedGroups.length} proposed group
                            {p.proposedGroups.length === 1 ? '' : 's'}
                          </span>
                        </>
                      )}
                    </td>
                    <td>{p.limitProfile}</td>
                    <td>
                      {p.activeKeys} / {p.totalKeys}
                    </td>
                    <td>{p.leftNowLabel}</td>
                    <td>{p.status}</td>
                    <td>{p.requestsLastHour}</td>
                    <td>
                      <button
                        type="button"
                        onClick={() => {
                          setSelectedProviderId(p.providerId);
                          setSelectedKeyId(null);
                          setDetails(null);
                        }}
                      >
                        Open
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </>
      )}
    </section>
  );
}
