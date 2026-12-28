import type { DialectStreamDecoder, DialectTranslator, ProviderConfig } from '../types.js';
import { anthropicMessagesDialect } from './anthropic-messages.js';
import { createCustomHttpDecoder, customHttpDialect } from './custom-http.js';
import { geminiNativeDialect } from './gemini-native.js';
import { openAiChatDialect } from './openai-chat.js';

/**
 * Dialect plugin registry.
 * Future non-SSE adapters (such as native AWS Bedrock SigV4 + binary eventstream)
 * can plug in here via `registerDialect()` without modifying the router.
 */
const dialects = new Map<string, DialectTranslator>([
  [openAiChatDialect.id, openAiChatDialect],
  [anthropicMessagesDialect.id, anthropicMessagesDialect],
  [geminiNativeDialect.id, geminiNativeDialect],
  [customHttpDialect.id, customHttpDialect],
]);

export function registerDialect(translator: DialectTranslator): void {
  dialects.set(translator.id, translator);
}

export function getDialect(id: string): DialectTranslator {
  const translator = dialects.get(id);
  if (!translator) {
    throw new Error(`Unknown API dialect: ${id}`);
  }
  return translator;
}

export function listDialectIds(): string[] {
  return Array.from(dialects.keys());
}

export function createDecoderForProvider(provider: ProviderConfig): DialectStreamDecoder {
  if (provider.dialect === 'custom-http') {
    return createCustomHttpDecoder(provider);
  }
  return getDialect(provider.dialect).createStreamDecoder();
}

export {
  anthropicMessagesDialect,
  createCustomHttpDecoder,
  customHttpDialect,
  geminiNativeDialect,
  openAiChatDialect,
};
