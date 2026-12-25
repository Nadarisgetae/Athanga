import { afterEach, describe, expect, it } from 'vitest';
import { startFakeProvider, type FakeProviderServer } from '../src/index.js';

let server: FakeProviderServer | undefined;

afterEach(async () => {
  if (server) {
    await server.close();
    server = undefined;
  }
});

async function postChat(baseUrl: string, signal?: AbortSignal): Promise<Response> {
  return fetch(`${baseUrl}/v1/chat/completions`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: 'Bearer test-fake-key',
    },
    body: JSON.stringify({ model: 'fake-model', stream: true, messages: [] }),
    ...(signal ? { signal } : {}),
  });
}

describe('fake-provider', () => {
  it('streams normal SSE chunks, usage, and [DONE], and records requests', async () => {
    server = await startFakeProvider({ kind: 'ok', chunks: ['hi ', 'there'] });
    const res = await postChat(server.url);
    const text = await res.text();

    expect(res.status).toBe(200);
    expect(text).toContain('"content":"hi "');
    expect(text).toContain('"content":"there"');
    expect(text).toContain('"usage"');
    expect(text).toContain('data: [DONE]');
    expect(server.requests).toHaveLength(1);
    expect(server.requests[0]?.headers.authorization).toBe('Bearer test-fake-key');
  });

  it('returns 429 with Retry-After header', async () => {
    server = await startFakeProvider({ kind: 'rate_limit_429', retryAfterSeconds: 5 });
    const res = await postChat(server.url);
    const body = (await res.json()) as { error: { code: string } };

    expect(res.status).toBe(429);
    expect(res.headers.get('retry-after')).toBe('5');
    expect(body.error.code).toBe('rate_limit_exceeded');
  });

  it('stays silent until the client aborts', async () => {
    server = await startFakeProvider({ kind: 'silent' });
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 120);

    try {
      await expect(postChat(server.url, controller.signal)).rejects.toThrow();
    } finally {
      clearTimeout(timer);
    }
  });

  it('cuts the connection mid-stream after sending partial output', async () => {
    server = await startFakeProvider({ kind: 'cut_mid_stream', partialText: 'half-' });
    const res = await postChat(server.url);
    expect(res.status).toBe(200);
    await expect(res.text()).rejects.toThrow();
  });

  it('streams a broken tool call with malformed JSON arguments', async () => {
    server = await startFakeProvider({ kind: 'broken_tool_call', name: 'Read', badArguments: '{' });
    const res = await postChat(server.url);
    const text = await res.text();

    expect(res.status).toBe(200);
    expect(text).toContain('"tool_calls"');
    expect(text).toContain('"arguments":"{"');
    expect(text).toContain('data: [DONE]');
  });

  it('returns 401 for bad key and supports queued mode transitions', async () => {
    server = await startFakeProvider({ kind: 'ok' });
    server.queueModes({ kind: 'bad_key_401' });

    const first = await postChat(server.url);
    expect(first.status).toBe(401);

    const second = await postChat(server.url);
    expect(second.status).toBe(200);
  });
});
