import { describe, expect, it } from 'vitest';
import { ModelCatalog, meetsTaskQuality } from '../src/catalog.js';
import { validateProviderBaseUrl } from '../src/registry.js';
import { parseAndValidateToolCall } from '../src/tool-repair.js';
import type { ToolDefinition } from '../src/types.js';

const readTool: ToolDefinition = {
  name: 'Read',
  description: 'Read file',
  inputSchema: {
    type: 'object',
    properties: { path: { type: 'string' } },
    required: ['path'],
  },
  risk: 'read',
  source: 'builtin',
};

describe('tool-repair', () => {
  it('accepts valid JSON matching schema', () => {
    expect(parseAndValidateToolCall('{"path":"src/index.ts"}', readTool)).toEqual({
      ok: true,
      input: { path: 'src/index.ts' },
      repaired: false,
    });
  });

  it('repairs malformed LLM JSON via jsonrepair', () => {
    const res = parseAndValidateToolCall("{path: 'README.md',}", readTool);
    expect(res).toEqual({
      ok: true,
      input: { path: 'README.md' },
      repaired: true,
    });
  });

  it('rejects arguments missing required schema fields', () => {
    const res = parseAndValidateToolCall('{"wrong":"x"}', readTool);
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.error).toContain('required property');
    }
  });
});

describe('catalog & registry', () => {
  it('loads built-in catalog and checks task quality floors', () => {
    const catalog = new ModelCatalog();
    expect(catalog.list().length).toBeGreaterThanOrEqual(5);
    expect(meetsTaskQuality('basic', 'fast')).toBe(true);
    expect(meetsTaskQuality('basic', 'code')).toBe(false);
    expect(meetsTaskQuality('good', 'code')).toBe(true);
    expect(meetsTaskQuality('good', 'plan')).toBe(false);
    expect(meetsTaskQuality('best', 'plan')).toBe(true);
  });

  it('enforces https:// provider URLs outside test loopback mode', () => {
    expect(validateProviderBaseUrl('https://api.groq.com/openai/v1/')).toBe(
      'https://api.groq.com/openai/v1',
    );
    expect(() => validateProviderBaseUrl('http://api.example.com/v1')).toThrow(/https/i);
    expect(() => validateProviderBaseUrl('http://127.0.0.1:8080', false)).toThrow(/https/i);
    expect(validateProviderBaseUrl('http://127.0.0.1:8080/', true)).toBe('http://127.0.0.1:8080');
  });
});
