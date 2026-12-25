import { controlMessageSchema } from '@athanga/shared';

interface PortLike {
  start(): void;
  close(): void;
}

interface ParentPortLike {
  on(event: 'message', listener: (ev: { data: unknown; ports?: PortLike[] }) => void): void;
  postMessage(message: unknown): void;
}

const parentPort = (process as NodeJS.Process & { parentPort?: ParentPortLike }).parentPort;

if (!parentPort) {
  process.exit(1);
}

let rendererPort: PortLike | null = null;
const grantedFolders = new Set<string>();

parentPort.on('message', (event) => {
  const incomingPort = event.ports?.[0];
  if (incomingPort) {
    rendererPort?.close();
    rendererPort = incomingPort;
    incomingPort.start();
    return;
  }

  const parsed = controlMessageSchema.safeParse(event.data);
  if (!parsed.success) {
    return;
  }

  switch (parsed.data.kind) {
    case 'paths':
      parentPort.postMessage({ kind: 'ready' });
      break;
    case 'folderGrant':
      grantedFolders.add(parsed.data.path);
      break;
    case 'shutdown':
      rendererPort?.close();
      process.exit(0);
      break;
    default:
      break;
  }
});
