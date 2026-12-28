import { useState } from 'react';
import { formatRemaining } from '../model-utils.js';
import type { RendererRpcClient } from '../rpc-client.js';

export interface ProviderSummary {
  id: string;
  name: string;
  dialect: string;
  baseUrl: string;
  authStrategy: 'bearer' | 'x-api-key' | 'x-goog-api-key' | 'custom-header';
  privacyNote?: string | undefined;
  termsUrl?: string | undefined;
  source: 'builtin' | 'user';
}

export interface VaultStatusInfo {
  backend: 'safeStorage' | 'password';
  locked: boolean;
  needsPasswordSetup: boolean;
}

export interface VaultKeyItem {
  id: string;
  provider: string;
  label: string;
  last4: string;
  purposes: Array<'chat' | 'completion'>;
  enabled: boolean;
  sortOrder: number;
  createdAt: string;
  needsReentry: boolean;
}

export interface GatewayKeyStatus {
  keyId: string;
  providerId: string;
  label: string;
  last4: string;
  purposes: Array<'chat' | 'completion'>;
  state: 'ready' | 'cooling' | 'auth_paused' | 'disabled';
  remainingRequests: number | null;
  remainingTokens: number | null;
  limitSource: 'reported' | 'estimated' | 'unknown';
  cooldownUntil: string | null;
}

interface TestResult {
  ok: boolean;
  chat: boolean;
  streaming: boolean;
  tools: boolean;
  latencyMs: number;
  error?: string | undefined;
}

export interface KeysPanelProps {
  client: RendererRpcClient | null;
  portReady: boolean;
  providers: ProviderSummary[];
  dialects: string[];
  vaultStatus: VaultStatusInfo | null;
  vaultKeys: VaultKeyItem[];
  gatewayStatuses: GatewayKeyStatus[];
  onRefresh: () => Promise<void>;
  onNotice: (msg: string | null) => void;
  onGoToModels: () => void;
}

export function KeysPanel({
  client,
  portReady,
  providers,
  dialects,
  vaultStatus,
  vaultKeys,
  gatewayStatuses,
  onRefresh,
  onNotice,
  onGoToModels,
}: KeysPanelProps) {
  const [providerId, setProviderId] = useState('groq');
  const [label, setLabel] = useState('');
  const [secret, setSecret] = useState('');
  const [purposeChat, setPurposeChat] = useState(true);
  const [purposeCompletion, setPurposeCompletion] = useState(false);
  const [vaultPassword, setVaultPassword] = useState('');
  const [testModel, setTestModel] = useState('');
  const [testFeedback, setTestFeedback] = useState<string | null>(null);
  const [showCustomForm, setShowCustomForm] = useState(false);

  // Custom provider fields
  const [customId, setCustomId] = useState('');
  const [customName, setCustomName] = useState('');
  const [customDialect, setCustomDialect] = useState('openai-chat');
  const [customBaseUrl, setCustomBaseUrl] = useState('https://');
  const [customAuth, setCustomAuth] = useState<
    'bearer' | 'x-api-key' | 'x-goog-api-key' | 'custom-header'
  >('bearer');
  const [customAuthHeader, setCustomAuthHeader] = useState('');
  const [customPath, setCustomPath] = useState('/chat/completions');
  const [customTextPath, setCustomTextPath] = useState('choices.0.delta.content');

  const selectedProvider = providers.find((p) => p.id === providerId) ?? providers[0];
  const existingKeysForProvider = vaultKeys.filter(
    (k) => k.provider === (selectedProvider?.id ?? providerId),
  );
  const statusMap = new Map(gatewayStatuses.map((s) => [s.keyId, s]));

  const handleSaveKey = async () => {
    const activeProvider = selectedProvider?.id ?? providerId.trim();
    const cleanLabel = label.trim();
    const cleanKey = secret.trim();
    if (!client || !activeProvider || !cleanLabel || !cleanKey) {
      return;
    }
    const purposes: Array<'chat' | 'completion'> = [];
    if (purposeChat) purposes.push('chat');
    if (purposeCompletion) purposes.push('completion');
    if (purposes.length === 0) purposes.push('chat');

    try {
      await client.request('vault.add', {
        provider: activeProvider,
        label: cleanLabel,
        key: cleanKey,
        purposes,
      });
      setLabel('');
      onNotice(null);
      await onRefresh();
    } catch (err) {
      onNotice(`Could not save key: ${formatErr(err)}`);
      await onRefresh().catch(() => {});
    } finally {
      // Never retain typed API keys in renderer state (F-40).
      setSecret('');
    }
  };

  const handleTestKey = async (targetProviderId: string, keyId?: string) => {
    if (!client) return;
    setTestFeedback('Testing...');
    try {
      const params: Record<string, string> = { providerId: targetProviderId };
      if (keyId) params['keyId'] = keyId;
      if (testModel.trim()) params['model'] = testModel.trim();
      const { result } = await client.request<TestResult>('providers.test', params);
      if (result.ok) {
        setTestFeedback(
          `Test OK (${result.latencyMs} ms) — chat: ${result.chat ? 'yes' : 'no'}, streaming: ${result.streaming ? 'yes' : 'no'}, tools: ${result.tools ? 'yes' : 'no'}`,
        );
      } else {
        setTestFeedback(`Test failed (${result.latencyMs} ms): ${result.error ?? 'Unknown error'}`);
      }
      await onRefresh();
    } catch (err) {
      setTestFeedback(`Test failed: ${formatErr(err)}`);
    }
  };

  const handleToggleEnabled = async (item: VaultKeyItem) => {
    if (!client) return;
    try {
      await client.request('vault.setEnabled', { keyId: item.id, enabled: !item.enabled });
      await onRefresh();
    } catch (err) {
      onNotice(`Could not update key: ${formatErr(err)}`);
    }
  };

  const handleMove = async (index: number, delta: -1 | 1) => {
    if (!client) return;
    const nextIdx = index + delta;
    if (nextIdx < 0 || nextIdx >= vaultKeys.length) return;
    const ids = vaultKeys.map((k) => k.id);
    const current = ids[index];
    const target = ids[nextIdx];
    if (!current || !target) return;
    ids[index] = target;
    ids[nextIdx] = current;
    try {
      await client.request('vault.reorder', { orderedKeyIds: ids });
      await onRefresh();
    } catch (err) {
      onNotice(`Could not reorder keys: ${formatErr(err)}`);
    }
  };

  const handleDeleteKey = async (item: VaultKeyItem) => {
    if (!client) return;
    const confirmed = window.confirm(
      `Delete key "${item.provider} / ${item.label}"? Requests using this key will stop and switch to other available keys.`,
    );
    if (!confirmed) return;
    try {
      await client.request('vault.delete', { keyId: item.id });
      await onRefresh();
    } catch (err) {
      onNotice(`Could not delete key: ${formatErr(err)}`);
    }
  };

  const handleSetOrUnlockPassword = async () => {
    if (!client || !vaultPassword || !vaultStatus) return;
    try {
      const method = vaultStatus.needsPasswordSetup ? 'vault.setPassword' : 'vault.unlock';
      await client.request(method, { password: vaultPassword });
      onNotice(null);
      await onRefresh();
    } catch (err) {
      onNotice(`Vault password error: ${formatErr(err)}`);
    } finally {
      setVaultPassword('');
    }
  };

  const handleResetVault = async () => {
    if (!client) return;
    const confirmed = window.confirm(
      'Reset vault? All saved API keys will be permanently deleted (chats are kept).',
    );
    if (!confirmed) return;
    try {
      await client.request('vault.reset', { confirm: true });
      await onRefresh();
    } catch (err) {
      onNotice(`Vault reset error: ${formatErr(err)}`);
    }
  };

  const handleAddCustomProvider = async () => {
    if (!client) return;
    const capabilities: Record<string, unknown> =
      customDialect === 'custom-http'
        ? {
            customMapping: {
              path: customPath.trim() || '/chat/completions',
              textPath: customTextPath.trim() || 'choices.0.delta.content',
              ...(customAuthHeader.trim() ? { authHeaderName: customAuthHeader.trim() } : {}),
            },
          }
        : {};
    try {
      const added = await client.request<ProviderSummary>('providers.add', {
        id: customId.trim(),
        name: customName.trim(),
        dialect: customDialect,
        baseUrl: customBaseUrl.trim(),
        authStrategy: customAuth,
        ...(customAuthHeader.trim() ? { authHeaderName: customAuthHeader.trim() } : {}),
        capabilities,
      });
      setProviderId(added.result.id);
      setCustomId('');
      setCustomName('');
      setCustomBaseUrl('https://');
      setShowCustomForm(false);
      onNotice(null);
      await onRefresh();
    } catch (err) {
      onNotice(`Custom provider error: ${formatErr(err)}`);
    }
  };

  const handleRemoveProvider = async (provider: ProviderSummary) => {
    if (!client) return;
    const confirmed = window.confirm(
      `Remove custom provider "${provider.name}" and any keys attached to it?`,
    );
    if (!confirmed) return;
    try {
      await client.request('providers.remove', { id: provider.id });
      await onRefresh();
    } catch (err) {
      onNotice(`Could not remove provider: ${formatErr(err)}`);
    }
  };

  return (
    <section>
      <h1>Keys &amp; providers</h1>

      {vaultKeys.length === 0 && (
        <div className="guide-box" data-testid="first-start-guide">
          <strong>First-start guide</strong>
          <ol>
            <li>Add a provider API key below.</li>
            <li>
              Press <strong>Test</strong> to confirm it works.
            </li>
            <li>
              Go to{' '}
              <button type="button" className="link-button" onClick={onGoToModels}>
                Models
              </button>{' '}
              and pick your first-priority model.
            </li>
          </ol>
        </div>
      )}

      <p>
        Vault backend: <strong>{vaultStatus?.backend ?? '-'}</strong> | Status:{' '}
        <strong>
          {vaultStatus
            ? vaultStatus.locked
              ? vaultStatus.needsPasswordSetup
                ? 'password required'
                : 'locked'
              : 'ready'
            : 'loading'}
        </strong>
      </p>

      {vaultStatus?.backend === 'password' && vaultStatus.locked && (
        <div className="actions">
          <input
            type="password"
            value={vaultPassword}
            onChange={(e) => setVaultPassword(e.target.value)}
            placeholder={vaultStatus.needsPasswordSetup ? 'Set vault password' : 'Vault password'}
            aria-label="Vault password"
          />
          <button
            type="button"
            onClick={() => void handleSetOrUnlockPassword()}
            disabled={vaultPassword.length === 0}
          >
            {vaultStatus.needsPasswordSetup ? 'Set password' : 'Unlock'}
          </button>
          {!vaultStatus.needsPasswordSetup && (
            <button type="button" onClick={() => void handleResetVault()}>
              Reset vault
            </button>
          )}
        </div>
      )}

      <fieldset className="form-box">
        <legend>Add API key</legend>
        <div className="form-row">
          <label>
            Provider{' '}
            <select
              value={selectedProvider?.id ?? providerId}
              onChange={(e) => setProviderId(e.target.value)}
              aria-label="Key provider"
            >
              {providers.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name} ({p.id})
                </option>
              ))}
            </select>
          </label>
          <label>
            Label{' '}
            <input
              type="text"
              value={label}
              onChange={(e) => setLabel(e.target.value)}
              placeholder="personal"
              aria-label="Key label"
            />
          </label>
        </div>

        <div className="form-row">
          <label>
            Key{' '}
            <input
              type="password"
              value={secret}
              onChange={(e) => setSecret(e.target.value)}
              placeholder="Paste API key"
              aria-label="API key"
            />
          </label>
          <label>
            <input
              type="checkbox"
              checked={purposeChat}
              onChange={(e) => setPurposeChat(e.target.checked)}
            />{' '}
            chat
          </label>
          <label>
            <input
              type="checkbox"
              checked={purposeCompletion}
              onChange={(e) => setPurposeCompletion(e.target.checked)}
            />{' '}
            completion
          </label>
          <button
            type="button"
            onClick={() => void handleSaveKey()}
            disabled={
              !portReady ||
              Boolean(vaultStatus?.locked) ||
              label.trim().length === 0 ||
              secret.trim().length === 0
            }
          >
            Add key
          </button>
        </div>

        {selectedProvider?.privacyNote && (
          <p className="note">
            Privacy: {selectedProvider.privacyNote}{' '}
            {selectedProvider.termsUrl && (
              <button
                type="button"
                className="link-button"
                onClick={() => void window.athangaShell.openExternal(selectedProvider.termsUrl!)}
              >
                Provider terms
              </button>
            )}
          </p>
        )}

        {existingKeysForProvider.length > 0 && (
          <p className="note">
            Note: Some providers share rate limits across an account or forbid using extra accounts
            to bypass limits. Check the provider&apos;s terms before adding another key.
          </p>
        )}
      </fieldset>

      <div className="form-row">
        <label>
          Optional test model ID{' '}
          <input
            type="text"
            value={testModel}
            onChange={(e) => setTestModel(e.target.value)}
            placeholder="uses catalog default if blank"
            aria-label="Test model ID"
          />
        </label>
        {testFeedback && <span data-testid="provider-test-result">{testFeedback}</span>}
      </div>

      <h2>Saved keys (one router pool)</h2>
      <table className="plain-table" data-testid="vault-table">
        <thead>
          <tr>
            <th>Order</th>
            <th>Provider</th>
            <th>Label</th>
            <th>Key</th>
            <th>Purposes</th>
            <th>Status</th>
            <th>Left</th>
            <th>Actions</th>
          </tr>
        </thead>
        <tbody>
          {vaultKeys.length === 0 ? (
            <tr>
              <td colSpan={8}>No keys saved.</td>
            </tr>
          ) : (
            vaultKeys.map((item, idx) => {
              const st = statusMap.get(item.id);
              const statusText = item.needsReentry
                ? 'needs re-entry'
                : (st?.state ?? (item.enabled ? 'ready' : 'disabled'));
              return (
                <tr key={item.id} data-vault-label={item.label}>
                  <td>{idx + 1}</td>
                  <td>{item.provider}</td>
                  <td>{item.label}</td>
                  <td>..{item.last4}</td>
                  <td>{item.purposes.join(', ')}</td>
                  <td>{statusText}</td>
                  <td>{st ? formatRemaining(st) : 'unknown'}</td>
                  <td className="row-actions">
                    <button
                      type="button"
                      onClick={() => void handleMove(idx, -1)}
                      disabled={idx === 0}
                    >
                      Up
                    </button>
                    <button
                      type="button"
                      onClick={() => void handleMove(idx, 1)}
                      disabled={idx === vaultKeys.length - 1}
                    >
                      Down
                    </button>
                    <button
                      type="button"
                      onClick={() => void handleTestKey(item.provider, item.id)}
                    >
                      Test
                    </button>
                    <button type="button" onClick={() => void handleToggleEnabled(item)}>
                      {item.enabled ? 'Disable' : 'Enable'}
                    </button>
                    <button type="button" onClick={() => void handleDeleteKey(item)}>
                      Delete
                    </button>
                  </td>
                </tr>
              );
            })
          )}
        </tbody>
      </table>

      <div className="section-gap">
        <button type="button" onClick={() => setShowCustomForm((v) => !v)}>
          {showCustomForm ? 'Hide custom provider form' : 'Add custom provider'}
        </button>
      </div>

      {showCustomForm && (
        <fieldset className="form-box">
          <legend>Add custom HTTPS provider</legend>
          <div className="form-row">
            <label>
              ID{' '}
              <input
                type="text"
                value={customId}
                onChange={(e) => setCustomId(e.target.value)}
                placeholder="my-api"
              />
            </label>
            <label>
              Name{' '}
              <input
                type="text"
                value={customName}
                onChange={(e) => setCustomName(e.target.value)}
                placeholder="My API"
              />
            </label>
            <label>
              Dialect{' '}
              <select value={customDialect} onChange={(e) => setCustomDialect(e.target.value)}>
                {dialects.map((d) => (
                  <option key={d} value={d}>
                    {d}
                  </option>
                ))}
              </select>
            </label>
          </div>
          <div className="form-row">
            <label>
              Base URL{' '}
              <input
                type="text"
                value={customBaseUrl}
                onChange={(e) => setCustomBaseUrl(e.target.value)}
                placeholder="https://api.example.com/v1"
              />
            </label>
            <label>
              Auth{' '}
              <select
                value={customAuth}
                onChange={(e) =>
                  setCustomAuth(
                    e.target.value as 'bearer' | 'x-api-key' | 'x-goog-api-key' | 'custom-header',
                  )
                }
              >
                <option value="bearer">bearer</option>
                <option value="x-api-key">x-api-key</option>
                <option value="x-goog-api-key">x-goog-api-key</option>
                <option value="custom-header">custom-header</option>
              </select>
            </label>
            {customAuth === 'custom-header' && (
              <label>
                Header{' '}
                <input
                  type="text"
                  value={customAuthHeader}
                  onChange={(e) => setCustomAuthHeader(e.target.value)}
                  placeholder="X-API-Key"
                />
              </label>
            )}
          </div>
          {customDialect === 'custom-http' && (
            <div className="form-row">
              <label>
                Path{' '}
                <input
                  type="text"
                  value={customPath}
                  onChange={(e) => setCustomPath(e.target.value)}
                />
              </label>
              <label>
                Text path{' '}
                <input
                  type="text"
                  value={customTextPath}
                  onChange={(e) => setCustomTextPath(e.target.value)}
                />
              </label>
            </div>
          )}
          <button
            type="button"
            onClick={() => void handleAddCustomProvider()}
            disabled={!customId.trim() || !customName.trim() || !customBaseUrl.trim()}
          >
            Save provider
          </button>
        </fieldset>
      )}

      {providers.some((p) => p.source === 'user') && (
        <>
          <h2>Custom providers</h2>
          <ul className="event-list">
            {providers
              .filter((p) => p.source === 'user')
              .map((p) => (
                <li key={p.id}>
                  <span>
                    {p.name} ({p.id}) · {p.dialect} · {p.baseUrl}
                  </span>{' '}
                  <button type="button" onClick={() => void handleRemoveProvider(p)}>
                    Remove
                  </button>
                </li>
              ))}
          </ul>
        </>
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
