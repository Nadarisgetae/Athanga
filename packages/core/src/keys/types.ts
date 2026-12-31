export type LimitDimension = 'requests' | 'tokens_in' | 'tokens_out' | 'tokens_total' | 'money';
export type LimitWindow = 'minute' | 'hour' | 'day' | 'month';
export type LimitWindowKind = 'rolling' | 'fixed';
export type LimitResetRule = 'header' | 'utc_midnight' | 'pacific_midnight' | 'rolling';
export type LimitSource = 'provider_live' | 'provider_endpoint' | 'counted' | 'user' | 'unknown';
export type KeyTier = 'free' | 'paid' | 'unknown';
export type RequestKind = 'chat' | 'completion' | 'test';
export type ModelAccess = 'free' | 'paid' | 'mixed' | 'unknown';

export type LimitProfileId = 'groq' | 'openai' | 'anthropic' | 'openrouter' | 'gemini' | 'custom';

export interface LimitBucket {
  scopeType: 'key' | 'group';
  scopeId: string;
  providerId: string;
  model: string; // '*' or model ID
  dimension: LimitDimension;
  window: LimitWindow;
  windowKind: LimitWindowKind;
  resetRule: LimitResetRule;
  limit: number | null;
  used: number;
  remaining: number | null;
  resetsAt: string | null;
  source: LimitSource;
  readAt: string | null;
  drift: number | null;
  inferredWindow?: boolean | undefined;
}

export interface KeyGroupRecord {
  id: string;
  providerId: string;
  label: string;
  ownerHint: string | null;
  origin: 'auto' | 'manual';
  confirmed: boolean;
  createdAt: string;
}

export interface LimitReportRecord {
  id: string;
  scopeType: 'key' | 'group';
  scopeId: string;
  providerId: string;
  model: string;
  dimension: LimitDimension;
  window: LimitWindow;
  limitVal: number | null;
  remainingVal: number | null;
  resetsAt: string | null;
  source: LimitSource;
  readAt: string;
  drift: number | null;
}

export interface ManualLimitOverride {
  model: string; // '*' or model ID
  dimension: LimitDimension;
  window: LimitWindow;
  limit: number;
}

export interface ParsedLimitObservation {
  dimension: LimitDimension;
  window: LimitWindow;
  resetRule: LimitResetRule;
  limit: number | null;
  remaining: number | null;
  resetsAt: string | null;
  source: LimitSource;
  inferredWindow?: boolean | undefined;
  ownerHint?: string | null | undefined;
  isFreeTier?: boolean | undefined;
}

export interface TrafficSummaryRow {
  requests: number;
  tokensIn: number;
  tokensOut: number;
  estimatedCount: number;
}

export interface HourlyTrafficRow extends TrafficSummaryRow {
  hourIso: string;
}

export interface ModelCapacityView {
  model: string;
  name: string;
  access: ModelAccess;
  contextTokens: number;
  rpmLeft: number | null;
  tpmLeft: number | null;
  tpdLeft: number | null;
  todayTokensIn: number;
  todayTokensOut: number;
  todayRequests: number;
}

export interface ProviderOverviewRow {
  providerId: string;
  name: string;
  source: 'builtin' | 'custom';
  baseUrl: string;
  termsUrl: string | null;
  limitProfile: LimitProfileId;
  activeKeys: number;
  totalKeys: number;
  leftNowLabel: string;
  status: string;
  requestsLastHour: number;
  keys: KeySummaryRow[];
  proposedGroups: Array<{
    groupId: string;
    label: string;
    keyIds: string[];
    reason: string;
  }>;
}

export interface KeySummaryRow {
  id: string;
  providerId: string;
  label: string;
  last4: string;
  order: number;
  enabled: boolean;
  addedAt: string;
  groupId: string | null;
  groupLabel: string | null;
  tier: KeyTier;
  status: string;
  leftNowLabel: string;
  numbersFrom: string;
  requestsRunning: number;
  lastUsedAt: string | null;
  lastError: string | null;
}

export interface KeyDetailsView {
  key: KeySummaryRow;
  providerName: string;
  termsUrl: string | null;
  limitProfile: LimitProfileId;
  groupMembers: Array<{ id: string; label: string; last4: string }>;
  buckets: LimitBucket[];
  trafficLastHour: TrafficSummaryRow;
  trafficToday: TrafficSummaryRow;
  trafficAutocompleteToday: TrafficSummaryRow;
  hourlyLast24h: HourlyTrafficRow[];
  modelsAvailable: number;
  modelsFree: number;
  models: ModelCapacityView[];
  manualOverrides: ManualLimitOverride[];
  lastReadAt: string | null;
}

export interface KeysOverviewResponse {
  activeKeys: number;
  totalKeys: number;
  providersCount: number;
  requestsLastHour: number;
  freeModelsOnly: boolean;
  providers: ProviderOverviewRow[];
}
