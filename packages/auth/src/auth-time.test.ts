import { afterEach, describe, expect, it, vi } from 'vitest';

import { createAuth } from './auth.js';
import { isFreshLogin } from './session.js';

import type { LoginOptions, LoginResult } from './auth.js';

// Runs the real openid-client against a stubbed provider, so the max_age and
// auth_time checks below are openid-client's own, not a mock's.
const issuer = 'https://id.example';

function base64url(value: unknown): string {
  return Buffer.from(JSON.stringify(value)).toString('base64url');
}

function idToken(claims: Record<string, unknown>): string {
  return `${base64url({ alg: 'RS256', typ: 'JWT' })}.${base64url(claims)}.c2ln`;
}

function json(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    headers: { 'content-type': 'application/json' }
  });
}

function stubProvider(claims: () => Record<string, unknown>): void {
  vi.stubGlobal(
    'fetch',
    vi.fn((input: RequestInfo | URL): Promise<Response> => {
      const url = input instanceof Request ? input.url : String(input);
      if (url === `${issuer}/.well-known/openid-configuration`) {
        return Promise.resolve(
          json({
            issuer,
            authorization_endpoint: `${issuer}/oauth/v2/authorize`,
            token_endpoint: `${issuer}/oauth/v2/token`
          })
        );
      }
      if (url === `${issuer}/oauth/v2/token`) {
        const now = Math.floor(Date.now() / 1000);
        return Promise.resolve(
          json({
            access_token: 'at',
            token_type: 'Bearer',
            id_token: idToken({
              iss: issuer,
              aud: 'id',
              sub: 'u1',
              iat: now,
              exp: now + 60,
              email: 'a@b.c',
              ...claims()
            })
          })
        );
      }
      throw new Error(`unexpected request to ${url}`);
    })
  );
}

async function login(
  extraClaims: Record<string, unknown>,
  options?: LoginOptions
): Promise<LoginResult> {
  const auth = createAuth(() => ({
    issuer,
    clientId: 'id',
    clientSecret: 'secret',
    appUrl: 'https://app.example',
    sessionSecret: 'x'.repeat(32)
  }));
  let nonce = '';
  stubProvider(() => ({ nonce, ...extraClaims }));
  const start = await auth.startLogin('/x', options);
  const authorize = new URL(start.url);
  nonce = authorize.searchParams.get('nonce') ?? '';
  const state = authorize.searchParams.get('state') ?? '';
  return auth.finishLogin(
    `https://app.example/api/auth/callback?code=c&state=${state}`,
    start.cookie.value
  );
}

describe('auth_time against the real openid-client', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const now = (): number => Math.floor(Date.now() / 1000);

  it('accepts a plain login without auth_time, with no auth time in the session', async () => {
    const result = await login({});
    expect(result.session).not.toHaveProperty('authTime');
    expect(isFreshLogin(result.session, 600)).toBe(false);
  });

  it('rejects any login whose auth_time is not a number', async () => {
    await expect(login({ auth_time: String(now()) })).rejects.toMatchObject({
      code: 'exchange_failed'
    });
  });

  it('rejects a reauthentication whose id_token has no auth_time', async () => {
    await expect(login({}, { reauthenticate: true })).rejects.toMatchObject({
      code: 'exchange_failed'
    });
  });

  it('rejects a reauthentication whose auth_time is older than max_age', async () => {
    await expect(
      login({ auth_time: now() - 400 }, { reauthenticate: true })
    ).rejects.toMatchObject({ code: 'exchange_failed' });
  });

  it('accepts a reauthentication with a recent auth_time', async () => {
    const authTime = now() - 10;
    const result = await login(
      { auth_time: authTime },
      { reauthenticate: true }
    );
    expect(result.session.authTime).toBe(authTime);
    expect(isFreshLogin(result.session, 300)).toBe(true);
  });
});
