import { describe, expect, it } from 'vitest';
import { openAiChatDialect } from '../src/dialects/openai-chat.js';
import { ProviderHttpError, ProviderTimeoutError, streamSse } from '../src/sse.js';
import type { ProviderConfig } from '../src/types.js';

function makeResponse(
  chunks: string[],
  headers: Record<string, string> = {},
  status = 200,
): Response {
  const encoder = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const c of chunks) {
        controller.enqueue(encoder.encode(c));
      }
      controller.close();
    },
  });
  return new Response(body, { status, headers });
}

describe('streamSse', () => {
  it('parses CRLF, split chunks, and multi-line data events cleanly', async () => {
    const events = [];
    const fetchImpl: typeof fetch = async (_url, init) => {
      expect(init?.redirect).toBe('error');
      return makeResponse(
        ['event: message\r\nda', 'ta: line1\r\ndata: line2\r\n\r\n', 'data: [DONE]\n\n'],
        { 'x-ratelimit-remaining-requests': '42' },
      );
    };

    let capturedRemaining: number | undefined;
    for await (const ev of streamSse(
      'https://example.com/v1/chat/completions',
      { headers: {}, body: '{}' },
      {
        fetchImpl,
        onHeaders: (limits) => {
          capturedRemaining = limits.remainingRequests;
        },
      },
    )) {
      events.push(ev);
    }

    expect(capturedRemaining).toBe(42);
    expect(events).toEqual([{ event: 'message', data: 'line1\nline2' }, { data: '[DONE]' }]);
  });

  it('throws ProviderHttpError with Retry-After on 429', async () => {
    const fetchImpl: typeof fetch = async () =>
      new Response(JSON.stringify({ error: 'slow down' }), {
        status: 429,
        headers: { 'retry-after': '3', 'x-ratelimit-remaining-tokens': '0' },
      });

    await expect(async () => {
      for await (const _ of streamSse(
        'https://example.com',
        { headers: {}, body: '{}' },
        { fetchImpl },
      )) {
        // drain
      }
    }).rejects.toMatchObject({
      name: ProviderHttpError.name,
      status: 429,
      rateLimits: { retryAfterMs: 3000, remainingTokens: 0 },
    });
  });

  it('times out on silent first-byte response', async () => {
    const fetchImpl: typeof fetch = (_url, init) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new Error('aborted')));
      });

    await expect(async () => {
      for await (const _ of streamSse(
        'https://example.com',
        { headers: {}, body: '{}' },
        { fetchImpl, firstByteTimeoutMs: 40 },
      )) {
        // drain
      }
    }).rejects.toMatchObject({ name: ProviderTimeoutError.name, phase: 'first_byte' });
  });
});

describe('openai-chat dialect', () => {
  const geminiCompat: ProviderConfig = {
    id: 'gemini',
    name: 'Gemini',
    dialect: 'openai-chat',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai/',
    authStrategy: 'bearer',
    capabilities: { preserveToolCallMeta: true },
    source: 'builtin',
  };

  it('assembles split tool-call chunks and preserves Gemini thought_signature verbatim', () => {
    const decoder = openAiChatDialect.createStreamDecoder();
    const out1 = decoder.push({
      data: JSON.stringify({
        choices: [
          {
            delta: {
              tool_calls: [
                {
                  index: 0,
                  id: 'call_1',
                  function: { name: 'Read', arguments: '{"pa' },
                  extra_content: { google: { thought_signature: 'SIG_XYZ' } },
                },
              ],
            },
          },
        ],
      }),
    });
    const out2 = decoder.push({
      data: JSON.stringify({
        choices: [
          {
            delta: {
              tool_calls: [{ index: 0, function: { arguments: 'th":"a.ts"}' } }],
            },
            finish_reason: 'tool_calls',
          },
        ],
      }),
    });
    const out3 = decoder.push({ data: '[DONE]' });

    expect(out1).toEqual([]);
    expect(out2).toEqual([]);
    expect(out3).toEqual([
      {
        type: 'toolCall',
        id: 'call_1',
        name: 'Read',
        rawArguments: '{"path":"a.ts"}',
        providerMeta: { extra_content: { google: { thought_signature: 'SIG_XYZ' } } },
      },
      { type: 'done', finishReason: 'tool_calls' },
    ]);

    // Echoing back must include extra_content verbatim.
    const req = openAiChatDialect.toProviderRequest(
      {
        model: 'gemini-2.5-flash',
        messages: [
          {
            role: 'assistant',
            parts: [
              {
                type: 'toolCall',
                id: 'call_1',
                name: 'Read',
                input: { path: 'a.ts' },
                providerMeta: { extra_content: { google: { thought_signature: 'SIG_XYZ' } } },
              },
            ],
          },
        ],
      },
      geminiCompat,
      'fake-key',
    );

    const parsed = JSON.parse(req.body) as {
      messages: Array<{
        tool_calls?: Array<{ extra_content?: { google?: { thought_signature?: string } } }>;
      }>;
    };
    expect(parsed.messages[0]?.tool_calls?.[0]?.extra_content?.google?.thought_signature).toBe(
      'SIG_XYZ',
    );
  });
});
