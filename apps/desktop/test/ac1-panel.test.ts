import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import {
  KeysApiDetailsPanel,
  type KeyDetailsData,
  type KeysOverviewData,
} from '../src/renderer/src/components/KeysApiDetailsPanel.js';

const SECRET_KEY = 'sk-or-v1-never-render-this-secret-9999';

function makeOverview(): KeysOverviewData {
  return {
    activeKeys: 2,
    totalKeys: 2,
    providersCount: 2,
    requestsLastHour: 7,
    freeModelsOnly: false,
    providers: [
      {
        providerId: 'openrouter',
        name: 'OpenRouter',
        source: 'builtin',
        baseUrl: 'https://openrouter.ai/api/v1',
        termsUrl: 'https://openrouter.ai/terms',
        limitProfile: 'openrouter',
        activeKeys: 2,
        totalKeys: 2,
        leftNowLabel: '42 requests left',
        status: 'ready',
        requestsLastHour: 5,
        proposedGroups: [
          {
            groupId: 'grp-1',
            label: 'Proposed shared group (2 keys)',
            keyIds: ['k1', 'k2'],
            reason: 'Provider reported the same account owner.',
          },
        ],
        keys: [
          {
            id: 'k1',
            providerId: 'openrouter',
            label: 'Primary <script>alert(1)</script>',
            last4: '9999',
            order: 0,
            enabled: true,
            addedAt: '2026-12-31T10:00:00.000Z',
            groupId: null,
            groupLabel: null,
            tier: 'free',
            status: 'ready',
            leftNowLabel: '42 requests / day',
            numbersFrom: 'provider, checked',
            requestsRunning: 1,
            lastUsedAt: '2026-12-31T12:00:00.000Z',
            lastError: null,
          },
        ],
      },
      {
        providerId: 'gemini',
        name: 'Google Gemini',
        source: 'builtin',
        baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
        termsUrl: 'https://ai.google.dev/gemini-api/terms',
        limitProfile: 'gemini',
        activeKeys: 0,
        totalKeys: 0,
        leftNowLabel: 'No limit known (used today: 2)',
        status: 'no keys',
        requestsLastHour: 2,
        proposedGroups: [],
        keys: [],
      },
    ],
  };
}

function makeDetails(overview: KeysOverviewData): KeyDetailsData {
  const k = overview.providers[0]!.keys[0]!;
  return {
    key: { ...k, groupId: 'grp-conf', groupLabel: 'My Org' },
    providerName: 'OpenRouter',
    termsUrl: 'https://openrouter.ai/terms',
    limitProfile: 'openrouter',
    groupMembers: [
      { id: 'k1', label: 'Primary', last4: '9999' },
      { id: 'k2', label: 'Backup', last4: '8888' },
    ],
    buckets: [
      {
        scopeType: 'group',
        scopeId: 'grp-conf',
        providerId: 'openrouter',
        model: '*',
        dimension: 'requests',
        window: 'day',
        windowKind: 'fixed',
        resetRule: 'utc_midnight',
        limit: 50,
        used: 8,
        remaining: 42,
        resetsAt: '2027-01-01T00:00:00.000Z',
        source: 'provider_endpoint',
        readAt: '2026-12-31T12:00:00.000Z',
        drift: 1,
      },
    ],
    trafficLastHour: { requests: 5, tokensIn: 500, tokensOut: 200, estimatedCount: 1 },
    trafficToday: { requests: 8, tokensIn: 900, tokensOut: 300, estimatedCount: 0 },
    trafficAutocompleteToday: { requests: 2, tokensIn: 100, tokensOut: 40, estimatedCount: 0 },
    hourlyLast24h: [
      {
        hourIso: '2026-12-31T11:00:00.000Z',
        requests: 3,
        tokensIn: 400,
        tokensOut: 100,
        estimatedCount: 0,
      },
      {
        hourIso: '2026-12-31T12:00:00.000Z',
        requests: 5,
        tokensIn: 500,
        tokensOut: 200,
        estimatedCount: 1,
      },
    ],
    modelsAvailable: 2,
    modelsFree: 1,
    models: [
      {
        model: 'demo:free',
        name: 'Demo Free',
        access: 'free',
        contextTokens: 32768,
        rpmLeft: 20,
        tpmLeft: null,
        tpdLeft: null,
        todayTokensIn: 500,
        todayTokensOut: 200,
        todayRequests: 5,
      },
    ],
    manualOverrides: [],
    lastReadAt: '2026-12-31T12:00:00.000Z',
  };
}

describe('AC-1 KeysApiDetailsPanel rendering & safety', () => {
  it('renders Level 1 overview with status words, free-models-only toggle, and proposed group tag', () => {
    const html = renderToStaticMarkup(
      React.createElement(KeysApiDetailsPanel, {
        client: null,
        overview: makeOverview(),
        loadError: null,
        onRefreshOverview: async () => undefined,
        onGoToKeys: () => undefined,
        onNotice: () => undefined,
      }),
    );

    expect(html).toContain('data-testid="keys-api-level-1"');
    expect(html).toContain('Active keys: 2 / 2');
    expect(html).toContain('42 requests left');
    expect(html).toContain('No limit known (used today: 2)');
    expect(html).toContain('Use free models only');
    expect(html).toContain('1 proposed group');
    expect(html).toContain('Add key');
    expect(html).not.toContain(SECRET_KEY);
  });

  it('renders Level 2 provider details with proposed group confirm/decline and escaped key label', () => {
    const html = renderToStaticMarkup(
      React.createElement(KeysApiDetailsPanel, {
        client: null,
        overview: makeOverview(),
        loadError: null,
        onRefreshOverview: async () => undefined,
        onGoToKeys: () => undefined,
        onNotice: () => undefined,
        initialProviderId: 'openrouter',
      }),
    );

    expect(html).toContain('data-testid="keys-api-level-2"');
    expect(html).toContain('Confirm group');
    expect(html).toContain('Decline');
    expect(html).toContain('..9999');
    expect(html).toContain('provider, checked');
    expect(html).not.toContain('<script>alert(1)</script>');
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(html).not.toContain(SECRET_KEY);
  });

  it('renders Level 3 key details with group banner, tightest bucket, 24 h hourly table, models, and edit dialog', () => {
    const overview = makeOverview();
    const details = makeDetails(overview);
    const html = renderToStaticMarkup(
      React.createElement(KeysApiDetailsPanel, {
        client: null,
        overview,
        loadError: null,
        onRefreshOverview: async () => undefined,
        onGoToKeys: () => undefined,
        onNotice: () => undefined,
        initialProviderId: 'openrouter',
        initialKeyId: 'k1',
        initialDetails: details,
        initialOpenDialog: 'limits',
      }),
    );

    expect(html).toContain('data-testid="keys-api-level-3"');
    expect(html).toContain('data-testid="key-group-banner"');
    expect(html).toContain('data-testid="hourly-24h-table"');
    expect(html).toContain('data-testid="dialog-edit-limits"');
    expect(html).toContain('2 available, 1 free');
    expect(html).toContain('~5');
    expect(html).toContain('Autocomplete today');
    expect(html).toContain('Demo Free');
    expect(html).not.toContain(SECRET_KEY);
  });
});
