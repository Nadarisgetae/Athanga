import type {
  CanonicalRequest,
  CanonicalStreamEvent,
  DialectStreamDecoder,
  DialectTranslator,
  PreparedHttpRequest,
  ProviderConfig,
  RawSseEvent,
} from '../types.js';

function getByDotPath(obj: unknown, path: string): unknown {
  const parts = path.split('.').filter(Boolean);
  let current: unknown = obj;
  for (const part of parts) {
    if (current === null || typeof current !== 'object') {
      return undefined;
    }
    if (Array.isArray(current)) {
      const idx = Number.parseInt(part, 10);
      if (!Number.isInteger(idx) || idx < 0 || idx >= current.length) {
        return undefined;
      }
      current = current[idx];
    } else {
      current = (current as Record<string, unknown>)[part];
    }
  }
  return current;
}

/**
 * Configurable Custom HTTP/SSE dialect translator for non-standard APIs.
 * Uses dot-path field mapping configured on `provider.capabilities.customMapping`.
 */
export const customHttpDialect: DialectTranslator = {
  id: 'custom-http',

  toProviderRequest(
    req: CanonicalRequest,
    provider: ProviderConfig,
    apiKey: string,
  ): PreparedHttpRequest {
    const mapping = provider.capabilities.customMapping;
    if (!mapping) {
      throw new Error(`Provider "${provider.id}" uses custom-http dialect without customMapping`);
    }
    const cleanBase = provider.baseUrl.replace(/\/+$/, '');
    const suffix = mapping.path.startsWith('/') ? mapping.path : `/${mapping.path}`;

    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    const authHeader = mapping.authHeaderName ?? provider.authHeaderName ?? 'Authorization';
    const authPrefix =
      mapping.authPrefix ??
      provider.authPrefix ??
      (authHeader === 'Authorization' ? 'Bearer ' : '');
    headers[authHeader] = `${authPrefix}${apiKey}`;

    const body: Record<string, unknown> = {
      ...(mapping.extraBody ?? {}),
      model: req.model,
      messages: req.messages.map((m) => ({
        role: m.role,
        content: m.parts
          .filter((p) => p.type === 'text')
          .map((p) => p.text)
          .join(''),
      })),
      stream: req.stream ?? true,
    };
    if (req.system) {
      body['system'] = req.system;
    }

    return {
      url: `${cleanBase}${suffix}`,
      headers,
      body: JSON.stringify(body),
    };
  },

  createStreamDecoder(): DialectStreamDecoder {
    throw new Error('Use createCustomHttpDecoder(mapping) with custom-http provider');
  },
};

/** Builds a decoder bound to a specific provider's dot-path mapping. */
export function createCustomHttpDecoder(provider: ProviderConfig): DialectStreamDecoder {
  const mapping = provider.capabilities.customMapping;
  if (!mapping) {
    throw new Error(`Provider "${provider.id}" is missing customMapping`);
  }
  let sawDone = false;

  return {
    push(sse: RawSseEvent): CanonicalStreamEvent[] {
      const events: CanonicalStreamEvent[] = [];
      const trimmed = sse.data.trim();
      if (!trimmed) {
        return events;
      }
      if (trimmed === '[DONE]') {
        sawDone = true;
        events.push({ type: 'done' });
        return events;
      }
      let chunk: unknown;
      try {
        chunk = JSON.parse(trimmed);
      } catch {
        events.push({ type: 'error', code: 'PROVIDER_UNAVAILABLE', message: 'Malformed SSE JSON' });
        return events;
      }

      const textVal = getByDotPath(chunk, mapping.textPath);
      if (typeof textVal === 'string' && textVal.length > 0) {
        events.push({ type: 'text', delta: textVal });
      }
      if (mapping.inputTokensPath || mapping.outputTokensPath) {
        const inTok = mapping.inputTokensPath ? getByDotPath(chunk, mapping.inputTokensPath) : 0;
        const outTok = mapping.outputTokensPath ? getByDotPath(chunk, mapping.outputTokensPath) : 0;
        if (typeof inTok === 'number' || typeof outTok === 'number') {
          events.push({
            type: 'usage',
            inputTokens: typeof inTok === 'number' ? Math.max(0, Math.floor(inTok)) : 0,
            outputTokens: typeof outTok === 'number' ? Math.max(0, Math.floor(outTok)) : 0,
          });
        }
      }
      if (mapping.donePath && getByDotPath(chunk, mapping.donePath)) {
        sawDone = true;
        events.push({ type: 'done' });
      }
      return events;
    },

    flush(): CanonicalStreamEvent[] {
      return sawDone ? [] : [];
    },
  };
}
