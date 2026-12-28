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

function buildAuthHeaders(provider: ProviderConfig, apiKey: string): Record<string, string> {
  if (provider.authStrategy === 'x-api-key') {
    return { 'x-api-key': apiKey };
  }
  if (provider.authStrategy === 'x-goog-api-key') {
    return { 'x-goog-api-key': apiKey };
  }
  if (provider.authStrategy === 'custom-header' && provider.authHeaderName) {
    const prefix = provider.authPrefix ?? '';
    return { [provider.authHeaderName]: `${prefix}${apiKey}` };
  }
  return { Authorization: `Bearer ${apiKey}` };
}

function mapMessage(
  msg: CanonicalMessage,
  preserveToolCallMeta: boolean,
): Array<Record<string, unknown>> {
  if (msg.role === 'tool') {
    return msg.parts
      .filter((p) => p.type === 'toolResult')
      .map((part) => ({
        role: 'tool',
        tool_call_id: part.id,
        content: part.content,
      }));
  }

  if (msg.role === 'assistant') {
    const textParts = msg.parts
      .filter((p) => p.type === 'text')
      .map((p) => p.text)
      .join('');
    const toolCalls = msg.parts
      .filter((p) => p.type === 'toolCall')
      .map((part) => {
        const entry: Record<string, unknown> = {
          id: part.id,
          type: 'function',
          function: {
            name: part.name,
            arguments: part.rawArguments ?? JSON.stringify(part.input ?? {}),
          },
        };
        // Preserve opaque vendor extensions (e.g. Gemini extra_content.google.thought_signature).
        if (preserveToolCallMeta && part.providerMeta) {
          for (const [key, value] of Object.entries(part.providerMeta)) {
            entry[key] = value;
          }
        }
        return entry;
      });

    const out: Record<string, unknown> = {
      role: 'assistant',
      content: textParts.length > 0 ? textParts : toolCalls.length > 0 ? null : '',
    };
    if (toolCalls.length > 0) {
      out['tool_calls'] = toolCalls;
    }
    return [out];
  }

  // User message (supports text + data URL images).
  const hasImage = msg.parts.some((p) => p.type === 'image');
  if (!hasImage) {
    return [
      {
        role: 'user',
        content: msg.parts
          .filter((p) => p.type === 'text')
          .map((p) => p.text)
          .join(''),
      },
    ];
  }

  const content = msg.parts
    .map((part) => {
      if (part.type === 'text') {
        return { type: 'text', text: part.text };
      }
      if (part.type === 'image') {
        return { type: 'image_url', image_url: { url: part.dataUrl } };
      }
      return null;
    })
    .filter((item): item is NonNullable<typeof item> => item !== null);

  return [{ role: 'user', content }];
}

interface PendingToolCall {
  id: string;
  name: string;
  rawArguments: string;
  providerMeta?: Record<string, unknown> | undefined;
}

/**
 * OpenAI Chat Completions dialect translator.
 * Covers OpenRouter, Groq, xAI Grok, Mistral, Cohere v2 compat, DeepSeek, Together,
 * and Gemini's OpenAI-compatible endpoint (preserving `extra_content`).
 */
export const openAiChatDialect: DialectTranslator = {
  id: 'openai-chat',

  toProviderRequest(
    req: CanonicalRequest,
    provider: ProviderConfig,
    apiKey: string,
  ): PreparedHttpRequest {
    const caps = provider.capabilities;
    const preserveMeta = caps.preserveToolCallMeta ?? true;
    const messages: Array<Record<string, unknown>> = [];

    if (req.system) {
      messages.push({
        role: caps.supportsDeveloperRole ? 'developer' : 'system',
        content: req.system,
      });
    }
    for (const msg of req.messages) {
      messages.push(...mapMessage(msg, preserveMeta));
    }

    const body: Record<string, unknown> = {
      model: req.model,
      messages,
      stream: req.stream ?? true,
    };

    if ((req.stream ?? true) && (caps.supportsStreamUsage ?? true)) {
      body['stream_options'] = { include_usage: true };
    }
    if (req.temperature !== undefined) {
      body['temperature'] = req.temperature;
    }
    if (req.maxOutputTokens !== undefined) {
      const tokenField = caps.maxTokensField ?? 'max_tokens';
      body[tokenField] = req.maxOutputTokens;
    }
    if (req.reasoningEffort !== undefined) {
      body['reasoning_effort'] = req.reasoningEffort;
    }
    if (req.responseFormat === 'json') {
      body['response_format'] = { type: 'json_object' };
    }
    if (req.tools && req.tools.length > 0) {
      body['tools'] = req.tools.map((tool) => ({
        type: 'function',
        function: {
          name: tool.name,
          description: tool.description,
          parameters: tool.inputSchema,
          ...(caps.requiresStrictJsonSchema ? { strict: true } : {}),
        },
      }));
    }

    return {
      url: joinUrl(provider.baseUrl, '/chat/completions'),
      headers: {
        'Content-Type': 'application/json',
        ...buildAuthHeaders(provider, apiKey),
      },
      body: JSON.stringify(body),
    };
  },

  createStreamDecoder(): DialectStreamDecoder {
    const toolCalls = new Map<number, PendingToolCall>();
    let sawDone = false;
    let finishReason: string | undefined;

    const flushToolCalls = (): CanonicalStreamEvent[] => {
      const out: CanonicalStreamEvent[] = [];
      const indices = Array.from(toolCalls.keys()).sort((a, b) => a - b);
      for (const idx of indices) {
        const tc = toolCalls.get(idx);
        if (!tc) {
          continue;
        }
        out.push({
          type: 'toolCall',
          id: tc.id || `call_${idx}`,
          name: tc.name,
          rawArguments: tc.rawArguments,
          ...(tc.providerMeta ? { providerMeta: tc.providerMeta } : {}),
        });
      }
      toolCalls.clear();
      return out;
    };

    return {
      push(sse: RawSseEvent): CanonicalStreamEvent[] {
        const events: CanonicalStreamEvent[] = [];
        const trimmed = sse.data.trim();
        if (!trimmed) {
          return events;
        }
        if (trimmed === '[DONE]') {
          events.push(...flushToolCalls());
          if (!sawDone) {
            sawDone = true;
            events.push({ type: 'done', ...(finishReason ? { finishReason } : {}) });
          }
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

        if (chunk['error'] && typeof chunk['error'] === 'object') {
          const errObj = chunk['error'] as { message?: string; code?: string };
          events.push({
            type: 'error',
            code: errObj.code ?? 'PROVIDER_UNAVAILABLE',
            message: errObj.message ?? 'Provider stream error',
          });
          return events;
        }

        const usage = chunk['usage'] as
          { prompt_tokens?: number; completion_tokens?: number } | undefined;
        if (usage && (usage.prompt_tokens !== undefined || usage.completion_tokens !== undefined)) {
          events.push({
            type: 'usage',
            inputTokens: Math.max(0, Math.floor(usage.prompt_tokens ?? 0)),
            outputTokens: Math.max(0, Math.floor(usage.completion_tokens ?? 0)),
          });
        }

        const choices = Array.isArray(chunk['choices'])
          ? (chunk['choices'] as Array<Record<string, unknown>>)
          : [];
        const choice = choices[0];
        if (!choice) {
          return events;
        }

        const delta = (choice['delta'] ?? {}) as Record<string, unknown>;
        if (typeof delta['content'] === 'string' && delta['content'].length > 0) {
          events.push({ type: 'text', delta: delta['content'] });
        }
        const reasoningDelta = delta['reasoning_content'] ?? delta['reasoning'];
        if (typeof reasoningDelta === 'string' && reasoningDelta.length > 0) {
          events.push({ type: 'reasoning', delta: reasoningDelta });
        }

        if (Array.isArray(delta['tool_calls'])) {
          for (const rawTc of delta['tool_calls'] as Array<Record<string, unknown>>) {
            const idx = typeof rawTc['index'] === 'number' ? rawTc['index'] : 0;
            const existing = toolCalls.get(idx) ?? { id: '', name: '', rawArguments: '' };
            if (typeof rawTc['id'] === 'string') {
              existing.id = rawTc['id'];
            }
            const fn = rawTc['function'] as { name?: string; arguments?: string } | undefined;
            if (fn?.name) {
              existing.name += fn.name;
            }
            if (fn?.arguments) {
              existing.rawArguments += fn.arguments;
            }
            // Capture opaque extensions like Gemini `extra_content.google.thought_signature`.
            if (rawTc['extra_content'] && typeof rawTc['extra_content'] === 'object') {
              existing.providerMeta = {
                ...(existing.providerMeta ?? {}),
                extra_content: rawTc['extra_content'],
              };
            }
            toolCalls.set(idx, existing);
          }
        }

        if (typeof choice['finish_reason'] === 'string' && choice['finish_reason'].length > 0) {
          finishReason = choice['finish_reason'];
        }

        return events;
      },

      flush(): CanonicalStreamEvent[] {
        const out = flushToolCalls();
        return sawDone ? out : out;
      },
    };
  },
};
