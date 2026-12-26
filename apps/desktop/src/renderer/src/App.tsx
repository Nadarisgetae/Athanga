import type { EventMessage } from '@athanga/shared';
import { useEffect, useRef, useState } from 'react';
import type { CoreStatus } from '../../shared/shell-types.js';
import { RendererRpcClient } from './rpc-client.js';

interface ThreadItem {
  id: string;
  title: string;
  mode: string;
}

interface VaultStatusInfo {
  backend: 'safeStorage' | 'password';
  locked: boolean;
  needsPasswordSetup: boolean;
}

interface VaultKeyItem {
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
  const [status, setStatus] = useState<CoreStatus>({ state: 'starting' });
  const [coreId, setCoreId] = useState<string | null>(null);
  const [portReady, setPortReady] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [pingInput, setPingInput] = useState('hello');
  const [pingReply, setPingReply] = useState<string | null>(null);
  const [activeCountdownId, setActiveCountdownId] = useState<string | null>(null);
  const [events, setEvents] = useState<EventMessage[]>([]);
  const [selectedFolder, setSelectedFolder] = useState<string | null>(null);
  const [threads, setThreads] = useState<ThreadItem[]>([]);
  const [newThreadTitle, setNewThreadTitle] = useState('');
  const [vaultStatus, setVaultStatus] = useState<VaultStatusInfo | null>(null);
  const [vaultKeys, setVaultKeys] = useState<VaultKeyItem[]>([]);
  const [keyProvider, setKeyProvider] = useState('groq');
  const [keyLabel, setKeyLabel] = useState('');
  const [keySecret, setKeySecret] = useState('');
  const [purposeChat, setPurposeChat] = useState(true);
  const [purposeCompletion, setPurposeCompletion] = useState(false);
  const [vaultPassword, setVaultPassword] = useState('');

  const clientRef = useRef<RendererRpcClient | null>(null);

  const loadThreads = async (client: RendererRpcClient) => {
    const { result } = await client.request<{ threads: ThreadItem[] }>('threads.list', {});
    setThreads(result.threads);
  };

  const loadVault = async (client: RendererRpcClient) => {
    const { result: statusRes } = await client.request<VaultStatusInfo>('vault.status', {});
    setVaultStatus(statusRes);
    const { result: listRes } = await client.request<{ keys: VaultKeyItem[] }>('vault.list', {});
    setVaultKeys(listRes.keys);
  };

  useEffect(() => {
    const shell = window.athangaShell;
    let active = true;

    const client = new RendererRpcClient({
      onReady: ({ coreInstanceId, restarted }) => {
        if (!active) {
          return;
        }
        setCoreId(coreInstanceId);
        setPortReady(true);
        if (restarted) {
          setNotice('CORE_RESTARTED: Core restarted with a new instance ID; sequence reset.');
          setActiveCountdownId(null);
        }
        void client.subscribe('system').catch((err) => {
          setNotice(`Subscribe error: ${JSON.stringify(err)}`);
        });
        void loadThreads(client).catch((err) => {
          setNotice(`Threads error: ${JSON.stringify(err)}`);
        });
        void loadVault(client).catch((err) => {
          setNotice(`Vault error: ${JSON.stringify(err)}`);
        });
      },
      onEvent: (event) => {
        if (!active) {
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
        if (!active) {
          return;
        }
        setNotice(`REPLAY_GAP: ${message}`);
      },
    });
    clientRef.current = client;

    const onMessage = (event: MessageEvent) => {
      if (event.source !== window) {
        return;
      }
      if (
        event.data &&
        typeof event.data === 'object' &&
        (event.data as { type?: string }).type === 'athanga:core-port' &&
        event.ports.length > 0
      ) {
        const port = event.ports[0];
        if (port) {
          client.attachPort(port);
        }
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
      if (!active) {
        return;
      }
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
  }, []);

  const handlePing = async () => {
    const client = clientRef.current;
    if (!client) {
      return;
    }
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
    if (!client) {
      return;
    }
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
    if (!client || !title) {
      return;
    }
    try {
      await client.request<ThreadItem>('threads.create', { title });
      setNewThreadTitle('');
      await loadThreads(client);
    } catch (err) {
      setNotice(`Create thread error: ${JSON.stringify(err)}`);
    }
  };

  const handleRenameThread = async (thread: ThreadItem) => {
    const client = clientRef.current;
    if (!client) {
      return;
    }
    const next = window.prompt('Rename thread:', thread.title)?.trim();
    if (!next || next === thread.title) {
      return;
    }
    try {
      await client.request<ThreadItem>('threads.rename', { id: thread.id, title: next });
      await loadThreads(client);
    } catch (err) {
      setNotice(`Rename thread error: ${JSON.stringify(err)}`);
    }
  };

  const handleDeleteThread = async (thread: ThreadItem) => {
    const client = clientRef.current;
    if (!client) {
      return;
    }
    const confirmed = window.confirm(
      `Permanently delete "${thread.title}"? This cannot be undone.`,
    );
    if (!confirmed) {
      return;
    }
    try {
      await client.request('threads.delete', { id: thread.id });
      await loadThreads(client);
    } catch (err) {
      setNotice(`Delete thread error: ${JSON.stringify(err)}`);
    }
  };

  const handleSaveKey = async () => {
    const client = clientRef.current;
    const provider = keyProvider.trim();
    const label = keyLabel.trim();
    const key = keySecret.trim();
    if (!client || !provider || !label || !key) {
      return;
    }
    const purposes: Array<'chat' | 'completion'> = [];
    if (purposeChat) purposes.push('chat');
    if (purposeCompletion) purposes.push('completion');
    if (purposes.length === 0) purposes.push('chat');

    try {
      await client.request('vault.add', { provider, label, key, purposes });
      setKeyLabel('');
      await loadVault(client);
    } catch (err) {
      setNotice(`Vault add error: ${JSON.stringify(err)}`);
      await loadVault(client).catch(() => {});
    } finally {
      // Never retain the typed key in renderer state (F-40).
      setKeySecret('');
    }
  };

  const handleDeleteKey = async (item: VaultKeyItem) => {
    const client = clientRef.current;
    if (!client) {
      return;
    }
    const confirmed = window.confirm(`Delete saved key "${item.provider} / ${item.label}"?`);
    if (!confirmed) {
      return;
    }
    try {
      await client.request('vault.delete', { keyId: item.id });
      await loadVault(client);
    } catch (err) {
      setNotice(`Vault delete error: ${JSON.stringify(err)}`);
    }
  };

  const handleSetOrUnlockPassword = async () => {
    const client = clientRef.current;
    if (!client || !vaultPassword || !vaultStatus) {
      return;
    }
    try {
      const method = vaultStatus.needsPasswordSetup ? 'vault.setPassword' : 'vault.unlock';
      await client.request(method, { password: vaultPassword });
      await loadVault(client);
    } catch (err) {
      setNotice(`Vault password error: ${JSON.stringify(err)}`);
    } finally {
      setVaultPassword('');
    }
  };

  const handleResetVault = async () => {
    const client = clientRef.current;
    if (!client) {
      return;
    }
    const confirmed = window.confirm(
      'Reset vault? All saved API keys will be permanently deleted (chats are kept).',
    );
    if (!confirmed) {
      return;
    }
    try {
      await client.request('vault.reset', { confirm: true });
      await loadVault(client);
    } catch (err) {
      setNotice(`Vault reset error: ${JSON.stringify(err)}`);
    }
  };

  return (
    <main className="page">
      <h1>Athanga</h1>
      <p>
        Core: <strong data-testid="core-status">{formatStatus(status)}</strong> | Port:{' '}
        <strong data-testid="port-status">{portReady ? 'connected' : 'waiting'}</strong> | ID:{' '}
        <code data-testid="core-id">{coreId ? coreId.slice(0, 8) : '-'}</code>
      </p>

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

      <h2>Key vault</h2>
      <p>
        Backend: <strong>{vaultStatus?.backend ?? '-'}</strong> | Status:{' '}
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

      <div className="actions">
        <input
          type="text"
          value={keyProvider}
          onChange={(e) => setKeyProvider(e.target.value)}
          placeholder="Provider"
          aria-label="Key provider"
        />
        <input
          type="text"
          value={keyLabel}
          onChange={(e) => setKeyLabel(e.target.value)}
          placeholder="Label"
          aria-label="Key label"
        />
        <input
          type="password"
          value={keySecret}
          onChange={(e) => setKeySecret(e.target.value)}
          placeholder="API key"
          aria-label="API key"
        />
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
            keyProvider.trim().length === 0 ||
            keyLabel.trim().length === 0 ||
            keySecret.trim().length === 0
          }
        >
          Save key
        </button>
      </div>

      <ul className="event-list" data-testid="vault-list">
        {vaultKeys.length === 0 ? (
          <li>No keys saved.</li>
        ) : (
          vaultKeys.map((item) => (
            <li key={item.id} data-vault-label={item.label}>
              <span>
                {item.provider} · {item.label} · ..{item.last4} · {item.purposes.join(', ')} ·{' '}
                {item.needsReentry ? 'needs re-entry' : 'ok'}
              </span>{' '}
              <button type="button" onClick={() => void handleDeleteKey(item)}>
                Delete
              </button>
            </li>
          ))
        )}
      </ul>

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
    </main>
  );
}
