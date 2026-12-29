import { createHash, randomBytes } from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { CoreError } from '../router.js';

export interface PkcePair {
  readonly codeVerifier: string;
  readonly codeChallenge: string;
  readonly codeChallengeMethod: 'S256';
  readonly state: string;
}

/** Generates a PKCE (`S256`) verifier/challenge pair plus random CSRF `state` token. */
export function generatePkceState(): PkcePair {
  const codeVerifier = randomBytes(32).toString('base64url');
  const codeChallenge = createHash('sha256').update(codeVerifier, 'ascii').digest('base64url');
  const state = randomBytes(16).toString('base64url');
  return { codeVerifier, codeChallenge, codeChallengeMethod: 'S256', state };
}

export interface LoopbackOAuthCallback {
  readonly redirectUri: string;
  readonly state: string;
  readonly codeVerifier: string;
  waitForCode(): Promise<string>;
  close(): Promise<void>;
}

/**
 * Single-use OAuth callback server bound strictly to `127.0.0.1` on a random port (`0`)
 * with strict `state` validation and timeout (WP-13 Condition #12).
 */
export async function startOAuthLoopbackListener(
  options: {
    timeoutMs?: number | undefined;
    pkce?: PkcePair | undefined;
  } = {},
): Promise<LoopbackOAuthCallback> {
  const pkce = options.pkce ?? generatePkceState();
  const timeoutMs = options.timeoutMs ?? 120_000;
  let used = false;
  let closed = false;

  let resolveCode: (code: string) => void;
  let rejectCode: (err: Error) => void;
  const codePromise = new Promise<string>((resolve, reject) => {
    resolveCode = resolve;
    rejectCode = reject;
  });

  const server = http.createServer((req, res) => {
    if (used) {
      res.writeHead(410, { 'Content-Type': 'text/plain' });
      res.end('Callback already used.');
      return;
    }

    const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (reqUrl.pathname !== '/callback') {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('Not found');
      return;
    }

    used = true;
    const error = reqUrl.searchParams.get('error');
    const returnedState = reqUrl.searchParams.get('state');
    const code = reqUrl.searchParams.get('code');

    if (error) {
      res.writeHead(400, { 'Content-Type': 'text/plain' });
      res.end('Authorization failed. You can close this window.');
      rejectCode(new CoreError('PROVIDER_AUTH', `OAuth authorization error: ${error}`));
      void close();
      return;
    }

    if (!returnedState || returnedState !== pkce.state) {
      res.writeHead(400, { 'Content-Type': 'text/plain' });
      res.end('Invalid OAuth state. You can close this window.');
      rejectCode(new CoreError('PERMISSION_DENIED', 'OAuth state mismatch rejected.'));
      void close();
      return;
    }

    if (!code) {
      res.writeHead(400, { 'Content-Type': 'text/plain' });
      res.end('Missing authorization code. You can close this window.');
      rejectCode(new CoreError('PROVIDER_AUTH', 'OAuth callback missing code.'));
      void close();
      return;
    }

    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end('Login complete. You can close this window and return to Athanga.');
    resolveCode(code);
    void close();
  });

  const timer = setTimeout(() => {
    if (!used) {
      used = true;
      rejectCode(new CoreError('CANCELLED', 'OAuth login timed out.'));
      void close();
    }
  }, timeoutMs);

  const close = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    clearTimeout(timer);
    await new Promise<void>((resolve) => server.close(() => resolve()));
  };

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });

  const addr = server.address() as AddressInfo;
  return {
    redirectUri: `http://127.0.0.1:${addr.port}/callback`,
    state: pkce.state,
    codeVerifier: pkce.codeVerifier,
    waitForCode: () => codePromise,
    close,
  };
}
