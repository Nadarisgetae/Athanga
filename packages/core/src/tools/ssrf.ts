import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { CoreError } from '../router.js';

const MAX_REDIRECTS = 5;
const DEFAULT_FETCH_TIMEOUT_MS = 15_000;
const MAX_RESPONSE_BYTES = 512 * 1024;

function ipv4ToInt(ip: string): number {
  const parts = ip.split('.').map(Number);
  return (
    (((parts[0] ?? 0) << 24) |
      ((parts[1] ?? 0) << 16) |
      ((parts[2] ?? 0) << 8) |
      (parts[3] ?? 0)) >>>
    0
  );
}

function inCidrV4(ip: string, base: string, maskBits: number): boolean {
  const mask = maskBits === 0 ? 0 : (~0 << (32 - maskBits)) >>> 0;
  return (ipv4ToInt(ip) & mask) === (ipv4ToInt(base) & mask);
}

/**
 * Returns true if an IPv4 or IPv6 address belongs to loopback, link-local, RFC1918 private,
 * carrier-grade NAT, multicast, unspecified, or IPv6 unique-local/mapped-private ranges (Rule 10).
 */
export function isBlockedIp(rawIp: string): boolean {
  const ip = rawIp
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, '');
  const version = isIP(ip);
  if (version === 4) {
    return (
      inCidrV4(ip, '0.0.0.0', 8) ||
      inCidrV4(ip, '10.0.0.0', 8) ||
      inCidrV4(ip, '100.64.0.0', 10) ||
      inCidrV4(ip, '127.0.0.0', 8) ||
      inCidrV4(ip, '169.254.0.0', 16) ||
      inCidrV4(ip, '172.16.0.0', 12) ||
      inCidrV4(ip, '192.168.0.0', 16) ||
      inCidrV4(ip, '224.0.0.0', 4) ||
      inCidrV4(ip, '240.0.0.0', 4)
    );
  }
  if (version === 6) {
    // Handle IPv4-mapped IPv6 addresses like ::ffff:127.0.0.1
    if (ip.startsWith('::ffff:')) {
      const tail = ip.slice('::ffff:'.length);
      if (isIP(tail) === 4) {
        return isBlockedIp(tail);
      }
    }
    if (ip === '::' || ip === '::1') return true;
    const first = ip.split(':')[0] ?? '';
    const firstVal = Number.parseInt(first || '0', 16);
    // fc00::/7 (ULA), fe80::/10 (link-local), ff00::/8 (multicast)
    if ((firstVal & 0xfe00) === 0xfc00) return true;
    if ((firstVal & 0xffc0) === 0xfe80) return true;
    if ((firstVal & 0xff00) === 0xff00) return true;
    return false;
  }
  // Unparseable IP is blocked defensively.
  return true;
}

export interface AssertSafeUrlOptions {
  lookupFn?: ((hostname: string) => Promise<Array<{ address: string }>>) | undefined;
}

/**
 * Validates that a URL is `http://` or `https://`, not targeting localhost / metadata hosts,
 * and that every DNS-resolved address is public (not loopback/private/link-local).
 */
export async function assertSafePublicUrl(
  rawUrl: string,
  options: AssertSafeUrlOptions = {},
): Promise<URL> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new CoreError('INVALID_PARAMS', `Invalid URL: ${rawUrl}`);
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new CoreError(
      'PERMISSION_DENIED',
      `Blocked URL protocol "${parsed.protocol}". Only http:// and https:// are allowed.`,
    );
  }

  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host === 'metadata.google.internal' ||
    host.endsWith('.local')
  ) {
    throw new CoreError(
      'PERMISSION_DENIED',
      `Blocked local/private address "${parsed.hostname}" in WebFetch.`,
    );
  }

  if (isIP(host) !== 0) {
    if (isBlockedIp(host)) {
      throw new CoreError(
        'PERMISSION_DENIED',
        `Blocked local/private IP "${parsed.hostname}" in WebFetch.`,
      );
    }
    return parsed;
  }

  const resolveHost =
    options.lookupFn ?? ((hostname: string) => lookup(hostname, { all: true, verbatim: true }));
  const records = await resolveHost(host);
  if (records.length === 0) {
    throw new CoreError('TOOL_FAILED', `Could not resolve hostname "${parsed.hostname}".`);
  }
  for (const rec of records) {
    if (isBlockedIp(rec.address)) {
      throw new CoreError(
        'PERMISSION_DENIED',
        `Blocked hostname "${parsed.hostname}" because it resolves to private/local IP ${rec.address}.`,
      );
    }
  }
  return parsed;
}

export interface SafeWebFetchOptions {
  fetchImpl?: typeof fetch | undefined;
  lookupFn?: AssertSafeUrlOptions['lookupFn'];
  timeoutMs?: number | undefined;
  signal?: AbortSignal | undefined;
}

/**
 * Fetches a public URL with manual redirect handling so every redirect hop is re-checked
 * against the SSRF guard before following (Rule 10).
 */
export async function safeWebFetch(
  rawUrl: string,
  options: SafeWebFetchOptions = {},
): Promise<{ url: string; status: number; contentType: string; body: string }> {
  const fetchFn = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS;
  let currentUrl = rawUrl;

  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    const safeUrl = await assertSafePublicUrl(currentUrl, { lookupFn: options.lookupFn });
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const onExternalAbort = () => controller.abort();
    options.signal?.addEventListener('abort', onExternalAbort, { once: true });

    let response: Response;
    try {
      response = await fetchFn(safeUrl.toString(), {
        method: 'GET',
        redirect: 'manual',
        signal: controller.signal,
        headers: { 'User-Agent': 'Athanga/0.1 WebFetch' },
      });
    } finally {
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', onExternalAbort);
    }

    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get('location');
      if (!location) {
        throw new CoreError(
          'TOOL_FAILED',
          `Redirect (${response.status}) without Location header.`,
        );
      }
      currentUrl = new URL(location, safeUrl).toString();
      continue;
    }

    const contentType = response.headers.get('content-type') ?? '';
    const buf = Buffer.from(await response.arrayBuffer());
    const body = buf.subarray(0, MAX_RESPONSE_BYTES).toString('utf8');
    return { url: safeUrl.toString(), status: response.status, contentType, body };
  }

  throw new CoreError('TOOL_FAILED', `Too many redirects (>${MAX_REDIRECTS}).`);
}
