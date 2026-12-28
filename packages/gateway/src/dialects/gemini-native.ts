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

function mapMessage(msg: CanonicalMessage): Record<string, unknown> {
  if (msg.role === 'tool') {
    return {
      role: 'user',
      parts: msg.parts
        .filter((p) => p.type === 'toolResult')
        .map((part) => ({
          functionResponse: {
            name: part.name ?? part.id,
            response: { result: part.content },
          },
        })),
    };
  }

  const role = msg.role === 'assistant' ? 'model' : 'user';
  const parts = msg.parts.map((part) => {
    if (part.type === 'text') {
      return { text: part.text };
    }
    if (part.type === 'image') {
      const match = part.dataUrl.match(/^data:([^;]+);base64,(.+)$/);
      return {
        inlineData: {
          mimeType: match?.[1] ?? part.mimeType,
          data: match?.[2] ?? '',
        },
      };
    }
    if (part.type === 'toolCall') {
      const entry: Record<string, unknown> = {
        functionCall: {
          name: part.name,
          args: part.input ?? {},
        },
      };
      // Preserve native Gemini thoughtSignature verbatim across tool turns.
      if (part.providerMeta?.['thoughtSignature'] !== undefined) {
        entry['thoughtSignature'] = part.providerMeta['thoughtSignature'];
      }
      return entry;
    }
    return {
      functionResponse: {
        name: part.name ?? part.id,
        response: { result: part.content },
      },
    };
  });

  return { role, parts };
}

/** Native Google Gemini REST/SSE dialect translator (`streamGenerateContent?alt=sse`). */
export const geminiNativeDialect: DialectTranslator = {
  id: 'gemini-native',

  toProviderRequest(
    req: CanonicalRequest,
    provider: ProviderConfig,
    apiKey: string,
  ): PreparedHttpRequest {
    const cleanBase = provider.baseUrl.replace(/\/+$/, '');
    const method = req.stream === false ? 'generateContent' : 'streamGenerateContent?alt=sse';
    const url = `${cleanBase}/models/${encodeURIComponent(req.model)}:${method}`;

    const body: Record<string, unknown> = {
      contents: req.messages.map(mapMessage),
    };
    if (req.system) {
      body['systemInstruction'] = { parts: [{ text: req.system }] };
    }
    const genConfig: Record<string, unknown> = {};
    if (req.temperature !== undefined) {
      genConfig['temperature'] = req.temperature;
    }
    if (req.maxOutputTokens !== undefined) {
      genConfig['maxOutputTokens'] = req.maxOutputTokens;
    }
    if (req.responseFormat === 'json') {
      genConfig['responseMimeType'] = 'application/json';
    }
    if (Object.keys(genConfig).length > 0) {
      body['generationConfig'] = genConfig;
    }
    if (req.tools && req.tools.length > 0) {
      body['tools'] = [
        {
          functionDeclarations: req.tools.map((tool) => ({
            name: tool.name,
            description: tool.description,
            parameters: tool.inputSchema,
          })),
        },
      ];
    }

    return {
      url,
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': apiKey,
      },
      body: JSON.stringify(body),
    };
  },

  createStreamDecoder(): DialectStreamDecoder {
    let callCounter = 0;
    let finishReason: string | undefined;
    let sawUsage = false;

    return {
      push(sse: RawSseEvent): CanonicalStreamEvent[] {
        const events: CanonicalStreamEvent[] = [];
        const trimmed = sse.data.trim();
        if (!trimmed || trimmed === '[DONE]') {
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

        const candidates = Array.isArray(chunk['candidates'])
          ? (chunk['candidates'] as Array<Record<string, unknown>>)
          : [];
        const cand = candidates[0];
        if (cand) {
          const content = cand['content'] as { parts?: Array<Record<string, unknown>> } | undefined;
          for (const part of content?.parts ?? []) {
            if (typeof part['text'] === 'string' && part['text'].length > 0) {
              if (part['thought'] === true) {
                events.push({ type: 'reasoning', delta: part['text'] });
              } else {
                events.push({ type: 'text', delta: part['text'] });
              }
            } else if (part['functionCall'] && typeof part['functionCall'] === 'object') {
              callCounter += 1;
              const fc = part['functionCall'] as { name?: string; args?: unknown };
              events.push({
                type: 'toolCall',
                id: `gem_call_${callCounter}`,
                name: fc.name ?? '',
                rawArguments: JSON.stringify(fc.args ?? {}),
                ...(part['thoughtSignature'] !== undefined
                  ? { providerMeta: { thoughtSignature: part['thoughtSignature'] } }
                  : {}),
              });
            }
          }
          if (typeof cand['finishReason'] === 'string') {
            finishReason = cand['finishReason'];
          }
        }

        const usage = chunk['usageMetadata'] as
          { promptTokenCount?: number; candidatesTokenCount?: number } | undefined;
        if (
          usage &&
          (usage.promptTokenCount !== undefined || usage.candidatesTokenCount !== undefined)
        ) {
          sawUsage = true;
          events.push({
            type: 'usage',
            inputTokens: Math.max(0, Math.floor(usage.promptTokenCount ?? 0)),
            outputTokens: Math.max(0, Math.floor(usage.candidatesTokenCount ?? 0)),
          });
        }

        return events;
      },

      flush(): CanonicalStreamEvent[] {
        if (finishReason || sawUsage) {
          return [{ type: 'done', ...(finishReason ? { finishReason } : {}) }];
        }
        return [];
      },
    };
  },
};
