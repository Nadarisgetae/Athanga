import http from 'node:http';
import type { AddressInfo } from 'node:net';

export type FakeProviderMode =
  | {
      kind: 'ok';
      chunks?: readonly string[];
      model?: string;
      inputTokens?: number;
      outputTokens?: number;
      responseHeaders?: Record<string, string>;
      omitUsage?: boolean;
    }
  | {
      kind: 'rate_limit_429';
      retryAfterSeconds?: number;
      message?: string;
      responseHeaders?: Record<string, string>;
      bodyHeaders?: Record<string, string>;
    }
  | { kind: 'silent' }
  | { kind: 'cut_mid_stream'; partialText?: string }
  | { kind: 'broken_tool_call'; name?: string; badArguments?: string }
  | { kind: 'bad_key_401'; message?: string };

export interface FakeKeyEndpointData {
  label?: string;
  usage?: number;
  usage_daily?: number;
  limit?: number | null;
  limit_remaining?: number | null;
  limit_reset?: string | null;
  is_free_tier?: boolean;
  creator_user_id?: string;
  owner?: string;
  free_model_daily_requests?: { limit: number; remaining: number; used?: number };
}

export interface FakeModelEntry {
  id: string;
  pricing?: { prompt: string; completion: string };
}

export interface RecordedRequest {
  method: string;
  url: string;
  headers: http.IncomingHttpHeaders;
  body: string;
}

export interface FakeProviderServer {
  readonly url: string;
  readonly port: number;
  readonly requests: RecordedRequest[];
  setMode(mode: FakeProviderMode): void;
  queueModes(...modes: FakeProviderMode[]): void;
  setKeyEndpoint(data: FakeKeyEndpointData | ((authHeader: string) => FakeKeyEndpointData)): void;
  setModels(models: FakeModelEntry[]): void;
  clearRequests(): void;
  close(): Promise<void>;
}

function writeSse(res: http.ServerResponse, payload: unknown): void {
  res.write(`data: ${JSON.stringify(payload)}\n\n`);
}

function readBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const parts: Buffer[] = [];
    req.on('data', (chunk: Buffer) => parts.push(chunk));
    req.on('end', () => resolve(Buffer.concat(parts).toString('utf8')));
    req.on('error', reject);
  });
}

function handleMode(
  mode: FakeProviderMode,
  req: http.IncomingMessage,
  res: http.ServerResponse,
): void {
  switch (mode.kind) {
    case 'ok': {
      const model = mode.model ?? 'fake-model';
      const chunks = mode.chunks ?? ['Hello', ' from ', 'fake provider.'];
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
        ...(mode.responseHeaders ?? {}),
      });
      for (const content of chunks) {
        writeSse(res, {
          id: 'chatcmpl-fake',
          object: 'chat.completion.chunk',
          model,
          choices: [{ index: 0, delta: { content }, finish_reason: null }],
        });
      }
      writeSse(res, {
        id: 'chatcmpl-fake',
        object: 'chat.completion.chunk',
        model,
        choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
        ...(mode.omitUsage
          ? {}
          : {
              usage: {
                prompt_tokens: mode.inputTokens ?? 10,
                completion_tokens: mode.outputTokens ?? chunks.length,
                total_tokens: (mode.inputTokens ?? 10) + (mode.outputTokens ?? chunks.length),
              },
            }),
      });
      res.write('data: [DONE]\n\n');
      res.end();
      return;
    }

    case 'rate_limit_429': {
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        ...(mode.responseHeaders ?? {}),
      };
      if (mode.retryAfterSeconds !== undefined) {
        headers['Retry-After'] = String(mode.retryAfterSeconds);
      }
      res.writeHead(429, headers);
      res.end(
        JSON.stringify({
          error: {
            message: mode.message ?? 'Rate limit exceeded',
            type: 'rate_limit_error',
            code: 'rate_limit_exceeded',
            ...(mode.bodyHeaders ? { metadata: { headers: mode.bodyHeaders } } : {}),
          },
        }),
      );
      return;
    }

    case 'silent': {
      // Hold connection open without sending headers or bytes until client aborts.
      req.once('close', () => {
        if (!res.writableEnded) {
          res.destroy();
        }
      });
      return;
    }

    case 'cut_mid_stream': {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache',
      });
      writeSse(res, {
        id: 'chatcmpl-cut',
        object: 'chat.completion.chunk',
        model: 'fake-model',
        choices: [
          {
            index: 0,
            delta: { content: mode.partialText ?? 'Partial reply before drop' },
            finish_reason: null,
          },
        ],
      });
      // Allow the partial chunk to flush, then abruptly sever the socket.
      setTimeout(() => res.destroy(new Error('Simulated mid-stream disconnect')), 10);
      return;
    }

    case 'broken_tool_call': {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache',
      });
      writeSse(res, {
        id: 'chatcmpl-tool',
        object: 'chat.completion.chunk',
        model: 'fake-model',
        choices: [
          {
            index: 0,
            delta: {
              tool_calls: [
                {
                  index: 0,
                  id: 'call_fake_1',
                  type: 'function',
                  function: {
                    name: mode.name ?? 'Read',
                    arguments: mode.badArguments ?? '{"path":',
                  },
                },
              ],
            },
            finish_reason: 'tool_calls',
          },
        ],
      });
      res.write('data: [DONE]\n\n');
      res.end();
      return;
    }

    case 'bad_key_401': {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          error: {
            message: mode.message ?? 'Invalid API key',
            type: 'authentication_error',
            code: 'invalid_api_key',
          },
        }),
      );
      return;
    }
  }
}

/**
 * Starts a local OpenAI-compatible SSE fake provider server bound strictly to 127.0.0.1
 * for deterministic, zero-quota testing (M27-A).
 */
export async function startFakeProvider(
  initialMode: FakeProviderMode = { kind: 'ok' },
): Promise<FakeProviderServer> {
  let defaultMode: FakeProviderMode = initialMode;
  let keyEndpoint: FakeKeyEndpointData | ((authHeader: string) => FakeKeyEndpointData) = {
    usage: 0,
    usage_daily: 0,
    limit: 10,
    limit_remaining: 10,
    is_free_tier: true,
  };
  let modelsList: FakeModelEntry[] = [
    { id: 'fake-model:free', pricing: { prompt: '0', completion: '0' } },
    { id: 'fake-paid', pricing: { prompt: '0.001', completion: '0.002' } },
  ];
  const modeQueue: FakeProviderMode[] = [];
  const requests: RecordedRequest[] = [];
  const sockets = new Set<import('node:net').Socket>();

  const server = http.createServer(async (req, res) => {
    const body = await readBody(req);
    requests.push({
      method: req.method ?? 'GET',
      url: req.url ?? '/',
      headers: req.headers,
      body,
    });

    if (req.method === 'GET' && req.url === '/v1/key') {
      const auth = String(req.headers.authorization ?? '');
      const data = typeof keyEndpoint === 'function' ? keyEndpoint(auth) : keyEndpoint;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data }));
      return;
    }

    if (req.method === 'GET' && req.url === '/v1/models') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: modelsList }));
      return;
    }

    if (req.method !== 'POST' || req.url !== '/v1/chat/completions') {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'Not found' } }));
      return;
    }

    const mode = modeQueue.shift() ?? defaultMode;
    handleMode(mode, req, res);
  });

  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });

  const address = server.address() as AddressInfo;

  return {
    url: `http://127.0.0.1:${address.port}`,
    port: address.port,
    requests,
    setMode(mode: FakeProviderMode): void {
      defaultMode = mode;
      modeQueue.length = 0;
    },
    queueModes(...modes: FakeProviderMode[]): void {
      modeQueue.push(...modes);
    },
    setKeyEndpoint(
      data: FakeKeyEndpointData | ((authHeader: string) => FakeKeyEndpointData),
    ): void {
      keyEndpoint = data;
    },
    setModels(models: FakeModelEntry[]): void {
      modelsList = models;
    },
    clearRequests(): void {
      requests.length = 0;
    },
    async close(): Promise<void> {
      for (const socket of sockets) {
        socket.destroy();
      }
      await new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
    },
  };
}
