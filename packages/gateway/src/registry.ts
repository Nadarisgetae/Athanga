import type { ProviderConfig } from './types.js';

/**
 * Built-in Layer-3 Provider Registry.
 * Maps provider IDs to API dialect, default HTTPS base URL, auth strategy, capabilities,
 * and plain privacy/terms reminders. User-added custom providers merge on top.
 */
export const BUILTIN_PROVIDERS: readonly ProviderConfig[] = [
  {
    id: 'groq',
    name: 'Groq',
    dialect: 'openai-chat',
    baseUrl: 'https://api.groq.com/openai/v1',
    authStrategy: 'bearer',
    capabilities: { supportsStreamUsage: true, maxTokensField: 'max_tokens' },
    privacyNote: 'Limits are shared org-wide. Check provider terms before adding multiple keys.',
    termsUrl: 'https://groq.com/terms-of-use/',
    source: 'builtin',
  },
  {
    id: 'openrouter',
    name: 'OpenRouter',
    dialect: 'openai-chat',
    baseUrl: 'https://openrouter.ai/api/v1',
    authStrategy: 'bearer',
    capabilities: { supportsStreamUsage: true, maxTokensField: 'max_tokens' },
    privacyNote: 'Free models may log prompts depending on upstream host settings.',
    termsUrl: 'https://openrouter.ai/terms',
    source: 'builtin',
  },
  {
    id: 'gemini',
    name: 'Google Gemini (OpenAI-compatible)',
    dialect: 'openai-chat',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
    authStrategy: 'bearer',
    capabilities: { supportsStreamUsage: true, preserveToolCallMeta: true },
    privacyNote: 'Free tier prompts may be used by Google to improve products. Check terms.',
    termsUrl: 'https://ai.google.dev/gemini-api/terms',
    source: 'builtin',
  },
  {
    id: 'gemini-native',
    name: 'Google Gemini (Native)',
    dialect: 'gemini-native',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
    authStrategy: 'x-goog-api-key',
    capabilities: { preserveToolCallMeta: true },
    privacyNote: 'Free tier prompts may be used by Google to improve products. Check terms.',
    termsUrl: 'https://ai.google.dev/gemini-api/terms',
    source: 'builtin',
  },
  {
    id: 'anthropic',
    name: 'Anthropic Claude',
    dialect: 'anthropic-messages',
    baseUrl: 'https://api.anthropic.com/v1',
    authStrategy: 'x-api-key',
    capabilities: { anthropicVersion: '2023-06-01' },
    privacyNote: 'Requires a paid API key. Review Anthropic commercial terms.',
    termsUrl: 'https://www.anthropic.com/legal/commercial-terms',
    source: 'builtin',
  },
  {
    id: 'xai',
    name: 'xAI Grok',
    dialect: 'openai-chat',
    baseUrl: 'https://api.x.ai/v1',
    authStrategy: 'bearer',
    capabilities: { supportsStreamUsage: true, maxTokensField: 'max_tokens' },
    privacyNote: 'Review xAI API terms and data retention policy.',
    termsUrl: 'https://x.ai/legal/terms-of-service',
    source: 'builtin',
  },
  {
    id: 'mistral',
    name: 'Mistral AI',
    dialect: 'openai-chat',
    baseUrl: 'https://api.mistral.ai/v1',
    authStrategy: 'bearer',
    capabilities: { supportsStreamUsage: true, maxTokensField: 'max_tokens' },
    fimPath: '/fim/completions',
    privacyNote: 'Check Mistral free-tier training opt-out and Codestral terms.',
    termsUrl: 'https://mistral.ai/terms/',
    source: 'builtin',
  },
  {
    id: 'cohere',
    name: 'Cohere (v2 OpenAI-compatible)',
    dialect: 'openai-chat',
    baseUrl: 'https://api.cohere.ai/compatibility/v1',
    authStrategy: 'bearer',
    capabilities: { supportsStreamUsage: false, maxTokensField: 'max_tokens' },
    privacyNote: 'Trial keys have strict rate limits. Check Cohere terms.',
    termsUrl: 'https://cohere.com/terms-of-use',
    source: 'builtin',
  },
];

/**
 * Validates a provider base URL.
 * Strictly requires `https://` in production to prevent SSRF (loopback HTTP allowed only in tests).
 */
export function validateProviderBaseUrl(rawUrl: string, allowLoopbackForTests = false): string {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`Invalid provider URL: ${rawUrl}`);
  }
  if (parsed.protocol === 'https:') {
    return parsed.toString().replace(/\/+$/, '');
  }
  if (
    allowLoopbackForTests &&
    parsed.protocol === 'http:' &&
    (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost')
  ) {
    return parsed.toString().replace(/\/+$/, '');
  }
  throw new Error('Provider base URL must use https://');
}

export function getBuiltinProvider(id: string): ProviderConfig | undefined {
  return BUILTIN_PROVIDERS.find((p) => p.id === id);
}
