import type {
  CanonicalMessage,
  CanonicalRequest,
  CanonicalStreamEvent,
  DialectStreamDecoder,
  DialectTranslator,
  PreparedHttpRequest,
  ProviderConfig,
  RawSseEvent,
} from '../types.js';

function joinUrl(baseUrl: string, suffix: string): string {
  const cleanBase = baseUrl.replace(/\/+$/, '');
  const cleanSuffix = suffix.startsWith('/') ? suffix : `/${suffix}`;
  return `${cleanBase}${cleanSuffix}`;
}

function mapMessage(msg: CanonicalMessage): Record<string, unknown> {
  if (msg.role === 'tool') {
    return {
      role: 'user',
      content: msg.parts
        .filter((p) => p.type === 'toolResult')
        .map((part) => ({
          type: 'tool_result',
          tool_use_id: part.id,
          content: part.content,
          ...(part.isError ? { is_error: true } : {}),
        })),
    };
  }

  const content = msg.parts.map((part) => {
    if (part.type === 'text') {
      return { type: 'text', text: part.text };
    }
    if (part.type === 'image') {
      const match = part.dataUrl.match(/^data:([^;]+);base64,(.+)$/);
      return {
        type: 'image',
        source: {
          type: 'base64',
          media_type: match?.[1] ?? part.mimeType,
          data: match?.[2] ?? '',
        },
      };
    }
    if (part.type === 'toolCall') {
      return {
        type: 'tool_use',
        id: part.id,
        name: part.name,
        input: part.input ?? {},
      };
    }
    return {
      type: 'tool_result',
      tool_use_id: part.id,
      content: part.content,
    };
  });

  return {
    role: msg.role,
    content,
  };
}

/** Anthropic Messages API dialect translator (Claude and Anthropic-compatible proxies). */
export const anthropicMessagesDialect: DialectTranslator = {
  id: 'anthropic-messages',

  toProviderRequest(
    req: CanonicalRequest,
    provider: ProviderConfig,
    apiKey: string,
  ): PreparedHttpRequest {
    const body: Record<string, unknown> = {
      model: req.model,
      max_tokens: req.maxOutputTokens ?? 4096,
      messages: req.messages.map(mapMessage),
      stream: req.stream ?? true,
    };
    if (req.system) {
      body['system'] = req.system;
    }
    if (req.temperature !== undefined) {
      body['temperature'] = req.temperature;
    }
    if (req.tools && req.tools.length > 0) {
      body['tools'] = req.tools.map((tool) => ({
        name: tool.name,
        description: tool.description,
        input_schema: tool.inputSchema,
      }));
    }

    const version = provider.capabilities.anthropicVersion ?? '2023-06-01';
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      'anthropic-version': version,
    };
    if (provider.authStrategy === 'bearer') {
      headers['Authorization'] = `Bearer ${apiKey}`;
    } else {
      headers['x-api-key'] = apiKey;
    }

    return {
      url: joinUrl(provider.baseUrl, '/messages'),
      headers,
      body: JSON.stringify(body),
    };
  },

  createStreamDecoder(): DialectStreamDecoder {
    let inputTokens = 0;
    let outputTokens = 0;
    let finishReason: string | undefined;
    const toolBlocks = new Map<number, { id: string; name: string; rawArguments: string }>();
    let sawDone = false;

    return {
      push(sse: RawSseEvent): CanonicalStreamEvent[] {
        const events: CanonicalStreamEvent[] = [];
        const trimmed = sse.data.trim();
        if (!trimmed) {
          return events;
        }
        let chunk: Record<string, unknown>;
        try {
          chunk = JSON.parse(trimmed) as Record<string, unknown>;
        } catch {
          events.push({
            type: 'error',
            code: 'PROVIDER_UNAVAILABLE',
            message: 'Malformed SSE JSON',
          });
          return events;
        }

        const type = (chunk['type'] as string | undefined) ?? sse.event;
        if (type === 'error') {
          const errObj = chunk['error'] as { type?: string; message?: string } | undefined;
          events.push({
            type: 'error',
            code: errObj?.type ?? 'PROVIDER_UNAVAILABLE',
            message: errObj?.message ?? 'Anthropic stream error',
          });
          return events;
        }

        if (type === 'message_start') {
          const msg = chunk['message'] as { usage?: { input_tokens?: number } } | undefined;
          if (msg?.usage?.input_tokens !== undefined) {
            inputTokens = msg.usage.input_tokens;
          }
          return events;
        }

        if (type === 'content_block_start') {
          const idx = typeof chunk['index'] === 'number' ? chunk['index'] : 0;
          const block = chunk['content_block'] as
            { type?: string; id?: string; name?: string } | undefined;
          if (block?.type === 'tool_use') {
            toolBlocks.set(idx, {
              id: block.id ?? `toolu_${idx}`,
              name: block.name ?? '',
              rawArguments: '',
            });
          }
          return events;
        }

        if (type === 'content_block_delta') {
          const idx = typeof chunk['index'] === 'number' ? chunk['index'] : 0;
          const delta = chunk['delta'] as
            { type?: string; text?: string; thinking?: string; partial_json?: string } | undefined;
          if (delta?.type === 'text_delta' && typeof delta.text === 'string') {
            events.push({ type: 'text', delta: delta.text });
          } else if (delta?.type === 'thinking_delta' && typeof delta.thinking === 'string') {
            events.push({ type: 'reasoning', delta: delta.thinking });
          } else if (delta?.type === 'input_json_delta' && typeof delta.partial_json === 'string') {
            const block = toolBlocks.get(idx);
            if (block) {
              block.rawArguments += delta.partial_json;
            }
          }
          return events;
        }

        if (type === 'content_block_stop') {
          const idx = typeof chunk['index'] === 'number' ? chunk['index'] : 0;
          const block = toolBlocks.get(idx);
          if (block) {
            toolBlocks.delete(idx);
            events.push({
              type: 'toolCall',
              id: block.id,
              name: block.name,
              rawArguments: block.rawArguments || '{}',
            });
          }
          return events;
        }

        if (type === 'message_delta') {
          const delta = chunk['delta'] as { stop_reason?: string } | undefined;
          if (delta?.stop_reason) {
            finishReason = delta.stop_reason;
          }
          const usage = chunk['usage'] as { output_tokens?: number } | undefined;
          if (usage?.output_tokens !== undefined) {
            outputTokens = usage.output_tokens;
          }
          return events;
        }

        if (type === 'message_stop') {
          if (inputTokens > 0 || outputTokens > 0) {
            events.push({ type: 'usage', inputTokens, outputTokens });
          }
          sawDone = true;
          events.push({ type: 'done', ...(finishReason ? { finishReason } : {}) });
        }

        return events;
      },

      flush(): CanonicalStreamEvent[] {
        const out: CanonicalStreamEvent[] = [];
        for (const block of toolBlocks.values()) {
          out.push({
            type: 'toolCall',
            id: block.id,
            name: block.name,
            rawArguments: block.rawArguments || '{}',
          });
        }
        toolBlocks.clear();
        if (!sawDone && (inputTokens > 0 || outputTokens > 0)) {
          out.push({ type: 'usage', inputTokens, outputTokens });
        }
        return out;
      },
    };
  },
};
