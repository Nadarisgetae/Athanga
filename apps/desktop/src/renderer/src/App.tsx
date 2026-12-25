import { useEffect, useState } from 'react';
import type { CoreStatus } from '../../shared/shell-types.js';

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

export function App() {
  const [status, setStatus] = useState<CoreStatus>({ state: 'starting' });
  const [selectedFolder, setSelectedFolder] = useState<string | null>(null);
  const [portReady, setPortReady] = useState(false);

  useEffect(() => {
    const shell = window.athangaShell;
    let active = true;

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
        port?.start();
        setPortReady(true);
      }
    };

    window.addEventListener('message', onMessage);
    const unsubscribe = shell.onCoreStatus((next) => {
      setStatus(next);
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
    };
  }, []);

  const handlePickFolder = async () => {
    const folder = await window.athangaShell.pickFolder();
    setSelectedFolder(folder);
  };

  return (
    <main className="page">
      <h1>Athanga</h1>
      <p>
        Core: <strong>{formatStatus(status)}</strong>
      </p>
      <p>
        Port: <strong>{portReady ? 'connected' : 'waiting'}</strong>
      </p>

      {status.state === 'failed' && (
        <section className="error-box" aria-live="assertive">
          <p>{status.reason}</p>
          <p>Logs: {status.logPath}</p>
        </section>
      )}

      <div className="actions">
        <button type="button" onClick={() => void handlePickFolder()}>
          Pick folder
        </button>
      </div>

      {selectedFolder && <p>Selected folder: {selectedFolder}</p>}
    </main>
  );
}
