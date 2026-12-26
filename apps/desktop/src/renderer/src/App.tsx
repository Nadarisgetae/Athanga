import type { EventMessage } from '@athanga/shared';
import { useEffect, useRef, useState } from 'react';
import type { CoreStatus } from '../../shared/shell-types.js';
import { RendererRpcClient } from './rpc-client.js';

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

  const clientRef = useRef<RendererRpcClient | null>(null);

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
