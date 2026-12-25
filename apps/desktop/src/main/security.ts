import { isAbsolute, relative, resolve } from 'node:path';

export const APP_SCHEME = 'app';
export const APP_HOST = 'athanga';
export const APP_ORIGIN = `${APP_SCHEME}://${APP_HOST}`;

/**
 * Builds the Content-Security-Policy header.
 * Production forbids remote origins, inline scripts, and eval (rule 3.2 #1).
 */
export function buildCspHeader(isDev: boolean, devOrigin?: string): string {
  if (isDev && devOrigin) {
    const wsOrigin = devOrigin.replace(/^http:/, 'ws:').replace(/^https:/, 'wss:');
    return [
      `default-src 'self' ${devOrigin}`,
      `script-src 'self' 'unsafe-inline' ${devOrigin}`,
      `style-src 'self' 'unsafe-inline' ${devOrigin}`,
      `img-src 'self' data: ${devOrigin}`,
      `font-src 'self' ${devOrigin}`,
      `connect-src 'self' ${devOrigin} ${wsOrigin}`,
      "object-src 'none'",
      "base-uri 'none'",
      "frame-ancestors 'none'",
      "form-action 'none'",
    ].join('; ');
  }

  return [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self'",
    "img-src 'self' data:",
    "font-src 'self'",
    "connect-src 'self'",
    "object-src 'none'",
    "base-uri 'none'",
    "frame-ancestors 'none'",
    "form-action 'none'",
  ].join('; ');
}

/** Validates an external URL and allows only `https:` links. */
export function validateExternalHttpsUrl(raw: string): string | null {
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== 'https:' || parsed.hostname.length === 0) {
      return null;
    }
    return parsed.toString();
  } catch {
    return null;
  }
}

/**
 * Resolves an `app://athanga/...` request URL to a file strictly inside `rootDir`.
 * Returns `null` for wrong scheme/host, malformed escapes, null bytes, or path traversal.
 */
export function resolveAppAssetPath(rootDir: string, requestUrl: string): string | null {
  if (/(?:^|\/|\\)\.\.(?:\/|\\|$)/.test(requestUrl) || /%2e%2e/i.test(requestUrl)) {
    return null;
  }
  let parsed: URL;
  try {
    parsed = new URL(requestUrl);
  } catch {
    return null;
  }
  if (parsed.protocol !== `${APP_SCHEME}:` || parsed.host !== APP_HOST) {
    return null;
  }

  let decodedPath: string;
  try {
    decodedPath = decodeURIComponent(parsed.pathname);
  } catch {
    return null;
  }
  if (decodedPath.includes('\0') || decodedPath.includes('\\')) {
    return null;
  }

  const normalizedRel =
    decodedPath === '/' || decodedPath === '' ? 'index.html' : decodedPath.replace(/^\/+/, '');
  const resolvedRoot = resolve(rootDir);
  const candidate = resolve(resolvedRoot, normalizedRel);
  const rel = relative(resolvedRoot, candidate);

  if (rel.length === 0 || rel.startsWith('..') || isAbsolute(rel)) {
    return null;
  }
  return candidate;
}

/** Allows in-app navigation only to `app://athanga` (or the Vite dev server origin in dev). */
export function isAllowedNavigation(targetUrl: string, devOrigin?: string): boolean {
  try {
    const parsed = new URL(targetUrl);
    if (parsed.protocol === `${APP_SCHEME}:` && parsed.host === APP_HOST) {
      return true;
    }
    if (devOrigin && parsed.origin === new URL(devOrigin).origin) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

/** Confirms an IPC sender frame originates from our app (or dev origin). */
export function isTrustedSenderUrl(senderUrl: string, devOrigin?: string): boolean {
  return isAllowedNavigation(senderUrl, devOrigin);
}
