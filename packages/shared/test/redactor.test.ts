import { describe, expect, it } from 'vitest';
import { Redactor } from '../src/helpers/redactor.js';

describe('Redactor', () => {
  it('removes registered literal secrets and ignores very short values', () => {
    const redactor = new Redactor();
    const planted = 'my-super-secret-value-98765';
    redactor.registerSecret(planted);
    redactor.registerSecret('ab');

    expect(redactor.redactString(`token=${planted} and ab stays`)).toBe(
      'token=[REDACTED] and ab stays',
    );

    redactor.unregisterSecret(planted);
    expect(redactor.redactString(`token=${planted}`)).toBe(`token=${planted}`);
  });

  it('scrubs common API key patterns and Bearer headers', () => {
    const redactor = new Redactor();
    const fakeOpenAi = 'sk-test1234567890abcdef';
    const fakeGemini = 'AIzaSyFakeKey12345678901234567890';
    const fakeGroq = 'gsk_fakegroqkey1234567890';

    const out = redactor.redactString(
      `Authorization: Bearer abc.def.ghi openai=${fakeOpenAi} gemini=${fakeGemini} groq=${fakeGroq}`,
    );

    expect(out).not.toContain('abc.def.ghi');
    expect(out).not.toContain(fakeOpenAi);
    expect(out).not.toContain(fakeGemini);
    expect(out).not.toContain(fakeGroq);
    expect(out).toContain('Bearer [REDACTED]');
  });

  it('redacts nested objects, arrays, Errors, and handles cycles safely', () => {
    const redactor = new Redactor();
    const secret = 'vault-only-secret-xyz';
    redactor.registerSecret(secret);

    const payload: Record<string, unknown> = {
      ok: true,
      nested: { list: [`key=${secret}`, 42] },
      err: new Error(`Failed with ${secret}`),
    };
    payload['self'] = payload;

    const clean = redactor.redact(payload) as Record<string, unknown>;
    expect(JSON.stringify(clean)).not.toContain(secret);
    expect(clean['self']).toBe('[Circular]');
    expect((clean['err'] as Record<string, unknown>)['message']).toBe('Failed with [REDACTED]');
  });
});
