import { describe, expect, it } from 'vitest';
import {
  anthropicMessagesDialect,
  createDecoderForProvider,
  geminiNativeDialect,
  getDialect,
  listDialectIds,
  registerDialect,
} from '../src/dialects/index.js';
import type { ProviderConfig } from '../src/types.js';

describe('API dialects', () => {
  it('translates anthropic-messages requests and streaming tool_use blocks', () => {
    const provider: ProviderConfig = {
      id: 'anthropic',
      name: 'Anthropic',
      dialect: 'anthropic-messages',
      baseUrl: 'https://api.anthropic.com/v1',
      authStrategy: 'x-api-key',
      capabilities: { anthropicVersion: '2023-06-01' },
      source: 'builtin',
    };

    const req = anthropicMessagesDialect.toProviderRequest(
      {
        model: 'claude-test',
        system: 'Be brief',
        messages: [{ role: 'user', parts: [{ type: 'text', text: 'hi' }] }],
      },
      provider,
      'sk-ant-fake',
    );
    expect(req.url).toBe('https://api.anthropic.com/v1/messages');
    expect(req.headers['x-api-key']).toBe('sk-ant-fake');
    expect(req.headers['anthropic-version']).toBe('2023-06-01');
    expect(JSON.parse(req.body)).toMatchObject({ system: 'Be brief', stream: true });

    const decoder = anthropicMessagesDialect.createStreamDecoder();
    expect(
      decoder.push({
        data: JSON.stringify({ type: 'message_start', message: { usage: { input_tokens: 12 } } }),
      }),
    ).toEqual([]);
    expect(
      decoder.push({
        data: JSON.stringify({
          type: 'content_block_start',
          index: 0,
          content_block: { type: 'tool_use', id: 'toolu_1', name: 'Read' },
        }),
      }),
    ).toEqual([]);
    expect(
      decoder.push({
        data: JSON.stringify({
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'input_json_delta', partial_json: '{"path":"a.ts"}' },
        }),
      }),
    ).toEqual([]);
    expect(
      decoder.push({ data: JSON.stringify({ type: 'content_block_stop', index: 0 }) }),
    ).toEqual([{ type: 'toolCall', id: 'toolu_1', name: 'Read', rawArguments: '{"path":"a.ts"}' }]);
    expect(
      decoder.push({
        data: JSON.stringify({
          type: 'message_delta',
          delta: { stop_reason: 'tool_use' },
          usage: { output_tokens: 9 },
        }),
      }),
    ).toEqual([]);
    expect(decoder.push({ data: JSON.stringify({ type: 'message_stop' }) })).toEqual([
      { type: 'usage', inputTokens: 12, outputTokens: 9 },
      { type: 'done', finishReason: 'tool_use' },
    ]);
  });

  it('translates gemini-native requests and preserves thoughtSignature', () => {
    const provider: ProviderConfig = {
      id: 'gemini-native',
      name: 'Gemini Native',
      dialect: 'gemini-native',
      baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
      authStrategy: 'x-goog-api-key',
      capabilities: { preserveToolCallMeta: true },
      source: 'builtin',
    };

    const req = geminiNativeDialect.toProviderRequest(
      {
        model: 'gemini-2.5-flash',
        messages: [
          {
            role: 'assistant',
            parts: [
              {
                type: 'toolCall',
                id: 'c1',
                name: 'Read',
                input: { path: 'x.ts' },
                providerMeta: { thoughtSignature: 'NATIVE_SIG' },
              },
            ],
          },
        ],
      },
      provider,
      'AIza-fake',
    );
    expect(req.url).toContain('gemini-2.5-flash:streamGenerateContent?alt=sse');
    expect(req.headers['x-goog-api-key']).toBe('AIza-fake');
    expect(JSON.parse(req.body).contents[0].parts[0].thoughtSignature).toBe('NATIVE_SIG');

    const decoder = geminiNativeDialect.createStreamDecoder();
    const out = decoder.push({
      data: JSON.stringify({
        candidates: [
          {
            content: {
              parts: [
                {
                  functionCall: { name: 'Read', args: { path: 'x.ts' } },
                  thoughtSignature: 'NATIVE_SIG_2',
                },
              ],
            },
            finishReason: 'STOP',
          },
        ],
        usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 7 },
      }),
    });
    expect(out).toEqual([
      {
        type: 'toolCall',
        id: 'gem_call_1',
        name: 'Read',
        rawArguments: '{"path":"x.ts"}',
        providerMeta: { thoughtSignature: 'NATIVE_SIG_2' },
      },
      { type: 'usage', inputTokens: 5, outputTokens: 7 },
    ]);
    expect(decoder.flush()).toEqual([{ type: 'done', finishReason: 'STOP' }]);
  });

  it('decodes custom-http dot-path mappings and supports registering dialect plugins', () => {
    const custom: ProviderConfig = {
      id: 'custom-one',
      name: 'Custom One',
      dialect: 'custom-http',
      baseUrl: 'https://custom.example.com',
      authStrategy: 'custom-header',
      capabilities: {
        customMapping: {
          path: '/api/stream',
          authHeaderName: 'X-Custom-Token',
          authPrefix: '',
          textPath: 'payload.chunk.text',
          donePath: 'payload.finished',
        },
      },
      source: 'user',
    };

    const req = getDialect('custom-http').toProviderRequest(
      { model: 'm', messages: [{ role: 'user', parts: [{ type: 'text', text: 'yo' }] }] },
      custom,
      'tok',
    );
    expect(req.url).toBe('https://custom.example.com/api/stream');
    expect(req.headers['X-Custom-Token']).toBe('tok');

    const decoder = createDecoderForProvider(custom);
    expect(
      decoder.push({ data: JSON.stringify({ payload: { chunk: { text: 'hello' } } }) }),
    ).toEqual([{ type: 'text', delta: 'hello' }]);
    expect(decoder.push({ data: JSON.stringify({ payload: { finished: true } }) })).toEqual([
      { type: 'done' },
    ]);

    registerDialect({
      id: 'bedrock-plugin-stub',
      toProviderRequest: () => ({ url: 'https://example.com', headers: {}, body: '{}' }),
      createStreamDecoder: () => ({ push: () => [], flush: () => [] }),
    });
    expect(listDialectIds()).toContain('bedrock-plugin-stub');
  });
});
