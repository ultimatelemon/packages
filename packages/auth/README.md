# @ultimatelemon-eu/auth

Zitadel login for UltimateLemon apps: the OIDC authorization code flow with
PKCE, and a signed session cookie. It takes and returns plain values and
cookies, so it works in any framework; the Next.js wiring is ten lines.

```bash
npm install @ultimatelemon-eu/auth
```

Replaces the copies of `oidc.ts` and `session.ts` in `accounts` and `nova-v2`.

## Setup

```ts
// src/lib/auth.ts
import 'server-only';

import { createAuth } from '@ultimatelemon-eu/auth';

export const auth = createAuth(() => ({
  issuer: process.env.OIDC_ISSUER ?? '',
  clientId: process.env.OIDC_CLIENT_ID ?? '',
  clientSecret: process.env.OIDC_CLIENT_SECRET ?? '',
  appUrl: process.env.APP_URL ?? '',
  sessionSecret: process.env.SESSION_SECRET ?? '',
  cookiePrefix: 'myapp'
}));
```

Pass a function: nothing is read until the first login or session check, so
`next build` without env does not fail on an import.

| Option                 | Default                  | Does                                                                                                                                               |
| ---------------------- | ------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| `issuer`               | required                 | Zitadel instance URL                                                                                                                               |
| `clientId`             | required                 | OIDC client id                                                                                                                                     |
| `clientSecret`         | required                 | OIDC client secret                                                                                                                                 |
| `appUrl`               | required                 | Public URL of the app, including base path                                                                                                         |
| `sessionSecret`        | required                 | HS256 key for the session, 32+ characters                                                                                                          |
| `cookiePrefix`         | `'ul'`                   | Cookies become `__Host-<prefix>_session`                                                                                                           |
| `callbackPath`         | `'/api/auth/callback'`   | Register `appUrl + callbackPath` in Zitadel                                                                                                        |
| `scope`                | `'openid profile email'` |                                                                                                                                                    |
| `sessionMaxAgeSeconds` | 14 days                  | After this, back through Zitadel                                                                                                                   |
| `allowInsecureHttp`    | `false`                  | Allow a plain-http issuer on a loopback hostname only (`localhost`, `127.0.0.1`, `[::1]`, `*.localhost`); ignored when `NODE_ENV === 'production'` |

## Next.js

```ts
// src/app/api/auth/login/route.ts
import { cookies } from 'next/headers';
import { redirect } from 'next/navigation';

import { auth } from '@/lib/auth';

export async function GET(request: Request): Promise<never> {
  const next = new URL(request.url).searchParams.get('next');
  const { url, cookie } = await auth.startLogin(next);
  (await cookies()).set(cookie.name, cookie.value, cookie.options);
  redirect(url);
}
```

```ts
// src/app/api/auth/callback/route.ts
export async function GET(request: Request): Promise<never> {
  const store = await cookies();
  const result = await auth.finishLogin(
    request.url,
    store.get(auth.flowCookieName())?.value
  );
  for (const c of result.cookies) store.set(c.name, c.value, c.options);
  redirect(result.returnTo);
}
```

```ts
// anywhere on the server
const session = await auth.readSession(
  (await cookies()).get(auth.sessionCookieName())?.value
);
```

`startLogin`, `finishLogin` and `refreshTokens` throw an `AuthError` with a
`code` on a discovery failure: `discovery_failed`. `finishLogin` additionally
throws `flow_expired`, `exchange_failed`, `no_identity`, `profile_unreachable`
or `no_email`, and `refreshTokens` throws `refresh_failed`. Catch it in the
login route and the callback and show a page instead of a stack trace.

A throw from your own `options` config function (e.g. a lazily-read missing
env var) during `startLogin`, `finishLogin` or `refreshTokens` is never
wrapped as an `AuthError`: it propagates as-is. `finishLogin` can likewise
propagate a raw `TypeError` from a malformed `request.url`; `startLogin` never
reads the request, so that case doesn't apply there.

`readSession` only swallows problems with the _session itself_ — a
missing/malformed/expired/forged token, or a `sessionSecret` shorter than 32
characters — resolving to `null` the same as a missing cookie. It does not
swallow a throw from your own `options` config function: `readSession` reads
your config synchronously before it ever looks at the token, so that throw
escapes immediately, not even as a rejected promise.

The original error from the identity provider is in `cause`: for
`exchange_failed`, `refresh_failed` and `profile_unreachable` that can be a
token-endpoint response or userinfo claims (email, sub). Don't log or render
`cause` (or the whole `AuthError`, which carries it) as-is. Use
`describeAuthError()` for a safe summary instead:

```ts
import { describeAuthError } from '@ultimatelemon-eu/auth';

try {
  const result = await auth.finishLogin(request.url, flowCookie);
  // ...set result.cookies, redirect to result.returnTo
} catch (error) {
  logger.error(describeAuthError(error), 'login failed');
  // { name: 'AuthError', code: 'exchange_failed', message: 'exchange_failed' }
}
```

| Function                   | Returns                                                        |
| -------------------------- | -------------------------------------------------------------- |
| `describeAuthError(error)` | `{ name, code, message }` for an `AuthError`, `null` otherwise |

If a consumer needs the raw provider error (e.g. for a support ticket), read
`error.cause` directly and redact it first.

`readSession` checks signature, expiry, issuer and audience, and returns
`null` on any doubt. It uses `jose` only, so a `proxy.ts` can call it.

A session is `{ sub, email, name, authTime? }`, where `sub` is the Zitadel
user id and `authTime` (seconds) is when the user last entered credentials.
`authTime` is the id_token's `auth_time` claim and is left out when the
provider did not send a numeric one; it is never filled in with the login
time. Permissions do not belong in it: read them per request, so revoking
access works immediately rather than when the token expires.

### Claims at login

`finishLogin` also returns `claims`: the raw id_token claims. Use them for a
decision made once at login, such as mapping Zitadel project roles onto
another system's roles. They are not part of the session. Zitadel only puts
`urn:zitadel:iam:org:project:roles` in the id_token when the project asserts
roles on authentication and the app has "User roles inside ID Token" on.

```ts
const { claims } = await auth.finishLogin(request.url, flowCookie);
const roles = Object.keys(
  (claims['urn:zitadel:iam:org:project:roles'] as object | undefined) ?? {}
);
```

### Calling an API as the user

`finishLogin` also returns `tokens`: `{ accessToken, refreshToken?,
expiresAt? }`, with `expiresAt` in epoch seconds (left out when the provider
sends no `expires_in`). Send `accessToken` as `Authorization: Bearer` to your
own API. The package never puts tokens in the session cookie and never stores
them; where they live is up to the app.

- Ask for `offline_access` to get a refresh token, and for the Zitadel
  audience scope so the API accepts the token, through `scope`:
  `'openid profile email offline_access urn:zitadel:iam:org:project:id:<project id>:aud'`.
- Keep the tokens server-side, or in an encrypted httpOnly cookie. Never hand
  them to client JavaScript and never log them.
- Refresh shortly before `expiresAt` with
  `auth.refreshTokens(tokens.refreshToken)`. It returns new tokens; when the
  provider does not rotate the refresh token, the result carries the one you
  passed in. Store the result in place of the old tokens. A failed refresh
  throws `refresh_failed`: send the user through `startLogin` again.

```ts
const soon = Date.now() / 1000 + 60;
if (tokens.refreshToken && tokens.expiresAt && tokens.expiresAt < soon) {
  tokens = await auth.refreshTokens(tokens.refreshToken);
  // store tokens again
}
```

### Sensitive actions

Single sign-on can log a user in without asking for anything. Before showing
a secret, require a recent login with `isFreshLogin` and otherwise send the
user through Zitadel with `prompt=login`:

```ts
import { isFreshLogin } from '@ultimatelemon-eu/auth';

if (!isFreshLogin(session, 10 * 60)) {
  const { url, cookie } = await auth.startLogin(next, { reauthenticate: true });
  // set cookie, redirect to url
}
```

`isFreshLogin(session, maxAgeSeconds)` is `false` for a session without
`authTime`, so a provider that leaves out `auth_time` never passes as a fresh
login.

`reauthenticate: true` sends `prompt=login` and `max_age` (5 minutes, or
`maxAgeSeconds`). `maxAgeSeconds` on its own sends only `max_age`. With
`max_age` in the request the provider must return `auth_time`, and
`finishLogin` fails with `exchange_failed` when it is missing or older than
`max_age`. A plain `startLogin` sends neither, so whether `auth_time` is there
depends on the provider.

| Login option     | Sends                                       |
| ---------------- | ------------------------------------------- |
| `reauthenticate` | `prompt=login` and `max_age` (default 300)  |
| `maxAgeSeconds`  | `max_age`, a non-negative integer (seconds) |

### Upgrading to 2.0.0

- `Session.authTime` is optional. Compare it through `isFreshLogin` instead of
  `session.authTime > ...`.
- `finishLogin` no longer sets `authTime` to the current time when the
  id_token has no `auth_time`, `signSession` no longer defaults it to the
  signing time, and `verifySession` no longer falls back to `iat`.
- `reauthenticate: true` now also sends `max_age`; the callback fails with
  `exchange_failed` when the provider returns no or a stale `auth_time`.
- Sessions signed by 1.x may carry an invented `auth_time` (the login time,
  when Zitadel sent none), which 2.x cannot tell from a real one. Such a
  session passes `isFreshLogin(session, n)` for at most `n` seconds after that
  1.x login, so the gap closes `n` seconds after the upgrade is deployed. To
  close it at once, rotate `sessionSecret`, which signs everyone out.

## What it gets right

- **Reverse proxy.** Behind Traefik the request URL is the internal one. The
  token request must repeat the exact `redirect_uri` of the authorize request,
  so it is rebuilt from `appUrl` with only the query string taken from the
  request. Otherwise Zitadel answers `invalid_grant: redirect_uri does not
correspond`.
- **Base path.** The callback URL is joined as a string; `new URL('/api/...',
appUrl)` would drop `/account` from `https://id.example/account`.
- **Profile claims.** Zitadel leaves email and name out of the id_token unless
  "User Info inside ID Token" is on, so it falls back to the userinfo
  endpoint.
- **Open redirects.** `returnTo` goes through the URL parser: `/\evil.example`
  passes a string check for `//` but resolves to another origin. A path that
  resolves to `//` or `/\` after dot segments are removed (`/.//evil.example`)
  falls back to `/`.
- **Local http.** A plain-http issuer is rejected unless the consumer opts in
  with `allowInsecureHttp: true` — and never in production, regardless of that
  flag. The opt-in also only applies to a loopback issuer hostname
  (`localhost`, `127.0.0.1`, `[::1]`, or a `*.localhost` subdomain); a
  plain-http issuer on any other hostname is rejected even with
  `allowInsecureHttp: true`. Without the opt-in, or on a non-loopback host,
  discovery itself fails against a plain-http issuer, surfacing as
  `AuthError('discovery_failed')` like any other discovery failure.
- **Discovery** is cached per process, and retried after a failure.
