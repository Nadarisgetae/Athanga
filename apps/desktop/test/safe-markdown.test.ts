import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { SafeMarkdown, isSafeExternalUrl } from '../src/renderer/src/components/SafeMarkdown.js';

describe('SafeMarkdown', () => {
  it('escapes raw HTML instead of executing scripts or rendering raw tags', () => {
    const html = renderToStaticMarkup(
      createElement(SafeMarkdown, {
        text: 'Hello <script>alert(1)</script> and <img src="https://evil.example/x.png" onerror="alert(2)">',
      }),
    );
    expect(html).not.toContain('<script>');
    expect(html).not.toContain('<img ');
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
  });

  it('blocks remote markdown images instead of loading them', () => {
    const html = renderToStaticMarkup(
      createElement(SafeMarkdown, {
        text: 'Look: ![tracker](https://tracking.example/pixel.png)',
      }),
    );
    expect(html).not.toContain('<img ');
    expect(html).toContain('Image blocked for privacy: tracker');
  });

  it('only permits https:// external links and blocks javascript:/http:/data: URLs', () => {
    expect(isSafeExternalUrl('https://example.com/docs')).toBe('https://example.com/docs');
    expect(isSafeExternalUrl('http://example.com')).toBeNull();
    expect(isSafeExternalUrl('javascript:alert(1)')).toBeNull();
    expect(isSafeExternalUrl('data:text/html,<script>1</script>')).toBeNull();

    const html = renderToStaticMarkup(
      createElement(SafeMarkdown, {
        text: '[bad](javascript:alert(1)) and [good](https://example.com)',
      }),
    );
    expect(html).toContain('blocked link');
    expect(html).not.toContain('href="javascript:');
    expect(html).toContain('title="https://example.com/"');
  });
});
