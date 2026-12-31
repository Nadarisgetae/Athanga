import type {
  GatewayEvent,
  KeyPurpose,
  ModelCatalogEntry,
  TaskClass,
  ToolDefinition,
} from '@athanga/shared';

export type CanonicalRole = 'user' | 'assistant' | 'tool';

export type CanonicalPart =
  | { type: 'text'; text: string }
  | { type: 'image'; dataUrl: string; mimeType: string }
  | {
      type: 'toolCall';
      id: string;
      name: string;
      input: unknown;
      /** Raw JSON arguments string when echoing/repairing. */
      rawArguments?: string | undefined;
      /** Opaque vendor metadata (e.g. Gemini `extra_content.google.thought_signature`). */
      providerMeta?: Record<string, unknown> | undefined;
    }
  | {
      type: 'toolResult';
      id: string;
      name?: string | undefined;
      content: string;
      isError?: boolean | undefined;
    };

export interface CanonicalMessage {
  role: CanonicalRole;
  parts: CanonicalPart[];
  /** Optional message-level vendor metadata (e.g. Anthropic thinking signature). */
  providerMeta?: Record<string, unknown> | undefined;
}

export interface CanonicalRequest {
  model: string;
  system?: string | undefined;
  messages: CanonicalMessage[];
  tools?: ToolDefinition[] | undefined;
  temperature?: number | undefined;
  maxOutputTokens?: number | undefined;
  reasoningEffort?: 'low' | 'medium' | 'high' | undefined;
  responseFormat?: 'text' | 'json' | undefined;
  stream?: boolean | undefined;
}

export type CanonicalStreamEvent =
  | { type: 'text'; delta: string }
  | { type: 'reasoning'; delta: string }
  | {
      type: 'toolCall';
      id: string;
      name: string;
      rawArguments: string;
      providerMeta?: Record<string, unknown> | undefined;
    }
  | { type: 'usage'; inputTokens: number; outputTokens: number }
  | { type: 'done'; finishReason?: string | undefined }
  | { type: 'error'; code: string; message: string };

export interface DialectCapabilities {
  supportsDeveloperRole?: boolean | undefined;
  requiresStrictJsonSchema?: boolean | undefined;
  maxTokensField?: 'max_tokens' | 'max_completion_tokens' | undefined;
  supportsStreamUsage?: boolean | undefined;
  preserveToolCallMeta?: boolean | undefined;
  anthropicVersion?: string | undefined;
  customMapping?: CustomHttpMapping | undefined;
}

export interface CustomHttpMapping {
  path: string;
  authHeaderName?: string | undefined;
  authPrefix?: string | undefined;
  /** Dot-path inside each SSE JSON chunk for text delta (e.g. `choices.0.delta.content`). */
  textPath: string;
  /** Optional dot-path inside chunk for input/output tokens. */
  inputTokensPath?: string | undefined;
  outputTokensPath?: string | undefined;
  /** Optional dot-path indicating completion. */
  donePath?: string | undefined;
  /** Optional extra static JSON fields merged into the request body. */
  extraBody?: Record<string, unknown> | undefined;
}

export type BuiltInDialectId =
  'openai-chat' | 'anthropic-messages' | 'gemini-native' | 'custom-http';

export type AuthStrategy = 'bearer' | 'x-api-key' | 'x-goog-api-key' | 'custom-header';

export interface ProviderConfig {
  id: string;
  name: string;
  dialect: string;
  baseUrl: string;
  authStrategy: AuthStrategy;
  authHeaderName?: string | undefined;
  authPrefix?: string | undefined;
  capabilities: DialectCapabilities;
  privacyNote?: string | undefined;
  termsUrl?: string | undefined;
  fimPath?: string | undefined;
  source: 'builtin' | 'user';
}

export interface PreparedHttpRequest {
  url: string;
  headers: Record<string, string>;
  body: string;
}

export interface RawSseEvent {
  event?: string | undefined;
  data: string;
}

export interface DialectStreamDecoder {
  push(sse: RawSseEvent): CanonicalStreamEvent[];
  flush(): CanonicalStreamEvent[];
}

export interface DialectTranslator {
  readonly id: string;
  toProviderRequest(
    req: CanonicalRequest,
    provider: ProviderConfig,
    apiKey: string,
  ): PreparedHttpRequest;
  createStreamDecoder(): DialectStreamDecoder;
}

export interface RateLimitHeaders {
  retryAfterMs?: number | undefined;
  remainingRequests?: number | undefined;
  remainingTokens?: number | undefined;
  resetRequestsMs?: number | undefined;
  resetTokensMs?: number | undefined;
}

export interface KeyEntry {
  id: string;
  providerId: string;
  label: string;
  last4: string;
  purposes: KeyPurpose[];
  enabled: boolean;
  sortOrder: number;
}

export interface UsageEntry {
  keyId: string | null;
  providerId: string;
  model: string;
  inputTokens: number;
  outputTokens: number;
  attempt: number;
  outcome: string;
  latencyMs: number;
  tokensEstimated?: boolean | undefined;
  requestKind?: 'chat' | 'completion' | 'test' | undefined;
}

export interface LimitTrackerHooks {
  onRequestStarted(input: {
    reservationId: string;
    keyId: string;
    providerId: string;
    model: string;
    estimatedTokensIn: number;
    kind?: 'chat' | 'completion' | 'test' | undefined;
  }): void;
  onRequestFinished(input: {
    reservationId: string;
    keyId: string;
    providerId: string;
    model: string;
    tokensIn: number;
    tokensOut: number;
    estimated: boolean;
    estimatedTokensIn?: number | undefined;
    kind?: 'chat' | 'completion' | 'test' | undefined;
  }): void;
  onRequestFailed(input: {
    reservationId: string;
    keyId: string;
    providerId: string;
    model: string;
    reachedProvider: boolean;
    estimatedTokensIn: number;
    estimatedTokensOut?: number | undefined;
    errorMessage: string;
    kind?: 'chat' | 'completion' | 'test' | undefined;
  }): void;
  onRateLimited(input: {
    keyId: string;
    providerId: string;
    model: string;
    retryAfterMs?: number | undefined;
    reason?: string | undefined;
  }): void;
  onProviderHeaders(
    keyId: string,
    providerId: string,
    model: string,
    headers: Record<string, string>,
  ): void;
  rankCandidate(
    keyId: string,
    model: string,
    estimatedTokensIn: number,
  ): {
    effectiveRequests: number | null;
    effectiveTokens: number | null;
    isProviderReported: boolean;
    groupKey: string;
    skip: boolean;
  };
  getTokenCalibrationRatio?(model: string): number;
  isModelFree?(providerId: string, modelId: string): boolean;
}

export interface GatewayStatusEntry {
  keyId: string;
  providerId: string;
  label: string;
  last4: string;
  purposes: KeyPurpose[];
  state: 'ready' | 'cooling' | 'auth_paused' | 'disabled';
  remainingRequests: number | null;
  remainingTokens: number | null;
  limitSource: 'reported' | 'estimated' | 'unknown';
  cooldownUntil: string | null;
}

export interface ChatNeeds {
  tools?: boolean | undefined;
  vision?: boolean | undefined;
  json?: boolean | undefined;
  contextTokens?: number | undefined;
}

export interface ChatOptions {
  task: TaskClass;
  /** Rebuilds messages for each candidate model so smaller fallback models still fit (no M6 import). */
  build: (model: ModelCatalogEntry) => CanonicalRequest | Promise<CanonicalRequest>;
  tools?: ToolDefinition[] | undefined;
  needs?: ChatNeeds | undefined;
  /** Optional explicit model (`modelId` or `provider/modelId`). */
  model?: string | undefined;
  signal?: AbortSignal | undefined;
}

export interface CompleteOptions {
  prefix: string;
  suffix: string;
  fileName?: string | undefined;
  language?: string | undefined;
  model?: string | undefined;
  maxTokens?: number | undefined;
  signal?: AbortSignal | undefined;
}

export interface GatewayRuntimeConfig {
  priorityModels: Partial<Record<TaskClass, string>>;
  retries: number;
  firstByteTimeoutMs: number;
  stallTimeoutMs: number;
  maxTotalWaitMs: number;
}

export interface GatewayDependencies {
  listKeys: () => KeyEntry[];
  getSecret: (keyId: string) => Promise<string>;
  getProvider: (providerId: string) => ProviderConfig | undefined;
  listProviders: () => ProviderConfig[];
  recordUsage: (entry: UsageEntry) => void;
  getUsageSince?:
    ((sinceIso: string) => Array<{ keyId: string; requests: number; tokens: number }>) | undefined;
  limitTracker?: LimitTrackerHooks | undefined;
  getFreeModelsOnly?: (() => boolean) | undefined;
  priorityModels?: Partial<Record<TaskClass, string>> | undefined;
  allowLoopbackForTests?: boolean | undefined;
  firstByteTimeoutMs?: number | undefined;
  stallTimeoutMs?: number | undefined;
  maxTotalWaitMs?: number | undefined;
  retryBaseMs?: number | undefined;
  retryMaxMs?: number | undefined;
  authPauseMs?: number | undefined;
  circuitCooldownMs?: number | undefined;
  completeTimeoutMs?: number | undefined;
  retries?: number | undefined;
  now?: (() => number) | undefined;
  fetchImpl?: typeof fetch | undefined;
  waitFn?: ((ms: number, signal?: AbortSignal) => Promise<void>) | undefined;
}

export type { GatewayEvent, KeyPurpose, ModelCatalogEntry, TaskClass, ToolDefinition };
