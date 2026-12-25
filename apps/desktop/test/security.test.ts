import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  buildCspHeader,
  isAllowedNavigation,
  isTrustedSenderUrl,
  resolveAppAssetPath,
  validateExternalHttpsUrl,
} from '../src/main/security.js';
import {
  DEFAULT_WINDOW_BOUNDS,
  clampWindowBounds,
  parseWindowBounds,
} from '../src/main/window-state.js';

describe('security helpers', () => {
  it('builds a strict production CSP without unsafe-eval or remote scripts', () => {
    const csp = buildCspHeader(false);
    expect(csp).toContain("default-src 'self'");
    expect(csp).toContain("script-src 'self'");
    expect(csp).toContain("connect-src 'self'");
    expect(csp).toContain("object-src 'none'");
    expect(csp).not.toContain('unsafe-eval');
    expect(csp).not.toContain('unsafe-inline');
    expect(csp).not.toContain('http://');
  });

  it('allows dev server origin only when isDev is true', () => {
    const csp = buildCspHeader(true, 'http://localhost:5173');
    expect(csp).toContain('http://localhost:5173');
    expect(csp).toContain('ws://localhost:5173');
  });

  it('validates external URLs as https only', () => {
    expect(validateExternalHttpsUrl('https://example.com/docs')).toBe('https://example.com/docs');
    expect(validateExternalHttpsUrl('http://example.com')).toBeNull();
    expect(validateExternalHttpsUrl('file:///C:/Windows/win.ini')).toBeNull();
    expect(validateExternalHttpsUrl('javascript:alert(1)')).toBeNull();
    expect(validateExternalHttpsUrl('not a url')).toBeNull();
  });

  it('resolves app:// assets strictly inside rootDir and blocks traversal', () => {
    const root = resolve('/tmp/athanga-renderer');
    expect(resolveAppAssetPath(root, 'app://athanga/')).toBe(resolve(root, 'index.html'));
    expect(resolveAppAssetPath(root, 'app://athanga/assets/main.js')).toBe(
      resolve(root, 'assets/main.js'),
    );
    expect(resolveAppAssetPath(root, 'app://athanga/../../etc/passwd')).toBeNull();
    expect(resolveAppAssetPath(root, 'app://athanga/%2e%2e/%2e%2e/secret')).toBeNull();
    expect(resolveAppAssetPath(root, 'app://athanga/a\\..\\b')).toBeNull();
    expect(resolveAppAssetPath(root, 'app://other/index.html')).toBeNull();
    expect(resolveAppAssetPath(root, 'file:///C:/index.html')).toBeNull();
  });

  it('blocks external navigation and untrusted IPC senders', () => {
    expect(isAllowedNavigation('app://athanga/index.html')).toBe(true);
    expect(isAllowedNavigation('https://example.com')).toBe(false);
    expect(isAllowedNavigation('file:///C:/foo.html')).toBe(false);
    expect(isTrustedSenderUrl('http://localhost:5173/index.html', 'http://localhost:5173')).toBe(
      true,
    );
    expect(isTrustedSenderUrl('http://evil.example/index.html', 'http://localhost:5173')).toBe(
      false,
    );
  });
});

describe('window-state helpers', () => {
  it('parses valid bounds and falls back on malformed JSON', () => {
    expect(parseWindowBounds(null)).toEqual(DEFAULT_WINDOW_BOUNDS);
    expect(parseWindowBounds('{bad json')).toEqual(DEFAULT_WINDOW_BOUNDS);
    expect(parseWindowBounds('{"width":200,"height":100}')).toEqual({ width: 640, height: 480 });
  });

  it('drops off-screen coordinates while keeping dimensions', () => {
    const displays = [{ x: 0, y: 0, width: 1920, height: 1080 }];
    expect(clampWindowBounds({ x: 5000, y: 5000, width: 1000, height: 700 }, displays)).toEqual({
      width: 1000,
      height: 700,
    });
    expect(clampWindowBounds({ x: 100, y: 100, width: 1000, height: 700 }, displays)).toEqual({
      x: 100,
      y: 100,
      width: 1000,
      height: 700,
    });
  });
});
