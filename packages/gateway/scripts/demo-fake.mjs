import { startFakeProvider } from '@athanga/fake-provider';
import { ModelCatalog, ModelGateway } from '../dist/index.js';

const p1 = await startFakeProvider({ kind: 'rate_limit_429', retryAfterSeconds: 0 });
const p2 = await startFakeProvider({ kind: 'ok', chunks: ['Failover ', 'succeeded!'] });

const providers = new Map([
  [
    'primary',
    {
      id: 'primary',
      name: 'Fake Primary',
      dialect: 'openai-chat',
      baseUrl: `${p1.url}/v1`,
      authStrategy: 'bearer',
      capabilities: {},
      source: 'user',
    },
  ],
  [
    'backup',
    {
      id: 'backup',
      name: 'Fake Backup',
      dialect: 'openai-chat',
      baseUrl: `${p2.url}/v1`,
      authStrategy: 'bearer',
      capabilities: {},
      source: 'user',
    },
  ],
]);

const usage = [];
const gateway = new ModelGateway(
  {
    allowLoopbackForTests: true,
    retryBaseMs: 10,
    retryMaxMs: 20,
    listKeys: () => [
      { id: 'k1', providerId: 'primary', label: 'p1', last4: '1111', purposes: ['chat'], enabled: true, sortOrder: 0 },
      { id: 'k2', providerId: 'backup', label: 'p2', last4: '2222', purposes: ['chat'], enabled: true, sortOrder: 1 },
    ],
    getSecret: async () => 'fake-secret',
    getProvider: (id) => providers.get(id),
    listProviders: () => Array.from(providers.values()),
    recordUsage: (entry) => usage.push(entry),
    priorityModels: { fast: 'primary/demo-model' },
  },
  new ModelCatalog([
    {
      provider: 'primary',
      model: 'demo-model',
      name: 'Demo Primary',
      contextTokens: 32000,
      maxOutputTokens: 1024,
      tools: true,
      parallelTools: false,
      vision: false,
      json: true,
      fim: false,
      quality: 'good',
      speed: 'fast',
      tokenizer: 'cl100k',
      limits: { rpd: 10 },
      purposes: ['chat'],
      source: 'user',
    },
    {
      provider: 'backup',
      model: 'demo-model',
      name: 'Demo Backup',
      contextTokens: 32000,
      maxOutputTokens: 1024,
      tools: true,
      parallelTools: false,
      vision: false,
      json: true,
      fim: false,
      quality: 'good',
      speed: 'fast',
      tokenizer: 'cl100k',
      limits: { rpd: 10 },
      purposes: ['chat'],
      source: 'user',
    },
  ]),
);

try {
  for await (const ev of gateway.chat({
    task: 'fast',
    build: (model) => ({
      model: model.model,
      messages: [{ role: 'user', parts: [{ type: 'text', text: 'Hello' }] }],
    }),
  })) {
    console.log('EVENT:', JSON.stringify(ev));
  }
  console.log('STATUS:', JSON.stringify(gateway.status(), null, 2));
  console.log('USAGE COUNT:', usage.length);
} finally {
  await p1.close();
  await p2.close();
}
