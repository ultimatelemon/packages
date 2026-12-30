import { randomBytes } from 'node:crypto';
import { inspect } from 'node:util';
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
  type MockInstance
} from 'vitest';
import { decrypt, encrypt, loadEncryptionKey } from './index.js';

const KEY = randomBytes(32);
const UNWRAPPED = Symbol.for('@ultimatelemon-eu/crypto.unwrappedKey');

const ENV = {
  ENCRYPTION_KEY_WRAPPED: 'wrapped-ciphertext',
  INFISICAL_KMS_URL: 'http://infisical:8080/',
  INFISICAL_KMS_CLIENT_ID: 'client-id',
  INFISICAL_KMS_CLIENT_SECRET: 'client-secret',
  INFISICAL_KMS_KEY_ID: 'key-id'
};

interface Call {
  url: string;
  init: RequestInit;
}

function stubKms(plaintext = KEY.toString('base64'), decryptStatus = 200) {
  const calls: Call[] = [];
  vi.stubGlobal('fetch', (url: string, init: RequestInit) => {
    calls.push({ url, init });
    if (url.endsWith('/universal-auth/login')) {
      return Promise.resolve(Response.json({ accessToken: 'token' }));
    }
    if (decryptStatus !== 200) {
      return Promise.resolve(
        Response.json(
          { error: 'PermissionDenied', message: 'server text' },
          { status: decryptStatus }
        )
      );
    }
    return Promise.resolve(Response.json({ plaintext }));
  });
  return calls;
}

beforeEach(() => {
  delete process.env.ENCRYPTION_KEY;
  Object.assign(process.env, ENV);
});

afterEach(() => {
  for (const name of Object.keys(ENV)) delete process.env[name];
  delete (globalThis as { [UNWRAPPED]?: Buffer })[UNWRAPPED];
  vi.unstubAllGlobals();
});

describe('loadEncryptionKey', () => {
  it('unwraps the key with Infisical KMS', async () => {
    const calls = stubKms();
    await loadEncryptionKey();

    expect(calls.map((c) => c.url)).toEqual([
      'http://infisical:8080/api/v1/auth/universal-auth/login',
      'http://infisical:8080/api/v1/kms/keys/key-id/decrypt'
    ]);
    expect(JSON.parse(calls[1].init.body as string)).toEqual({
      ciphertext: 'wrapped-ciphertext'
    });
    expect(new Headers(calls[1].init.headers).get('authorization')).toBe(
      'Bearer token'
    );
  });

  it('opens values sealed with the plain key', async () => {
    process.env.ENCRYPTION_KEY = KEY.toString('base64');
    const sealed = encrypt('secret');
    delete process.env.ENCRYPTION_KEY;

    stubKms();
    await loadEncryptionKey();
    expect(decrypt(sealed)).toBe('secret');
  });

  it('is required before encrypting with a wrapped key', () => {
    expect(() => encrypt('x')).toThrow('await loadEncryptionKey()');
  });

  it('prefers a plain ENCRYPTION_KEY and skips KMS', async () => {
    process.env.ENCRYPTION_KEY = KEY.toString('base64');
    const calls = stubKms();
    await loadEncryptionKey();
    expect(calls).toHaveLength(0);
  });

  it('names the missing settings', async () => {
    delete process.env.INFISICAL_KMS_KEY_ID;
    await expect(loadEncryptionKey()).rejects.toThrow(
      'needs INFISICAL_KMS_KEY_ID'
    );
  });

  it('reports a failed decrypt without leaking secrets', async () => {
    stubKms(undefined, 403);
    const error = await loadEncryptionKey().catch((e: Error) => e);
    expect(String(error)).toBe('Error: Infisical KMS decrypt failed: 403');
  });

  it('rejects an unwrapped key that is not 32 bytes', async () => {
    stubKms(randomBytes(16).toString('base64'));
    await expect(loadEncryptionKey()).rejects.toThrow('got 16 bytes');
  });
});

type Reply = (init: RequestInit) => Promise<Response>;

const LOGIN = '/universal-auth/login';
const DECRYPT = '/decrypt';

const reply =
  (status: number, body: unknown): Reply =>
  () =>
    Promise.resolve(Response.json(body, { status }));
const html =
  (status: number): Reply =>
  () =>
    Promise.resolve(new Response('<h1>server text</h1>', { status }));
const refusedConnection: Reply = () =>
  Promise.reject(
    new TypeError('fetch failed: server text', {
      cause: Object.assign(new Error('server text'), { code: 'ECONNREFUSED' })
    })
  );
const hang: Reply = (init) =>
  new Promise((_, reject) => {
    init.signal?.addEventListener('abort', () =>
      reject(new DOMException('server text', 'AbortError'))
    );
  });
const own = (status: number, error: string): Reply =>
  reply(status, { statusCode: status, error, message: 'server text' });
const loggedIn = (token = 'token'): Reply => reply(200, { accessToken: token });
const opened = reply(200, { plaintext: KEY.toString('base64') });

// The last reply of a step repeats.
function script(login: Reply[], decrypt: Reply[] = [opened]) {
  const calls: { step: string; token: string | null; at: number }[] = [];
  const queues = { [LOGIN]: [...login], [DECRYPT]: [...decrypt] };
  vi.stubGlobal('fetch', (url: string, init: RequestInit) => {
    const step = url.endsWith(LOGIN) ? LOGIN : DECRYPT;
    calls.push({
      step,
      token: new Headers(init.headers).get('authorization'),
      at: performance.now()
    });
    const queue = queues[step];
    return (queue.length > 1 ? queue.shift()! : queue[0])(init);
  });
  return calls;
}

const steps = (calls: { step: string }[]): string[] => calls.map((c) => c.step);

async function settle(): Promise<{ error?: Error; ms: number }> {
  const start = performance.now();
  let result: { error?: Error; ms: number } | undefined;
  loadEncryptionKey().then(
    () => (result = { ms: performance.now() - start }),
    (error: Error) => (result = { error, ms: performance.now() - start })
  );
  for (let i = 0; i < 2000 && !result; i++) {
    await vi.advanceTimersByTimeAsync(100);
  }
  if (!result) throw new Error('did not settle within 200 seconds');
  return result;
}

describe('loadEncryptionKey while Infisical is away', () => {
  let warn: MockInstance<typeof console.warn>;

  beforeEach(() => {
    vi.useFakeTimers();
    warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it.each([
    ['a 5xx', own(503, 'ServerBusyError')],
    ['a refused connection', refusedConnection],
    ['a request that hangs', hang],
    ['a rate limit', own(429, 'RateLimitError')],
    ["a proxy's 403", html(403)],
    ["a proxy's 404", reply(404, { message: 'server text' })],
    ["a proxy's 200", html(200)]
  ])('recovers from %s', async (_, outage) => {
    const calls = script([outage, outage, loggedIn()], [outage, opened]);
    const { error } = await settle();

    expect(error).toBeUndefined();
    expect(decrypt(encrypt('secret'))).toBe('secret');
    // A failed decrypt keeps the token.
    expect(steps(calls)).toEqual([LOGIN, LOGIN, LOGIN, DECRYPT, DECRYPT]);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['login', 'answers with an error', [html(502)], [opened]],
    ['login', 'hangs', [hang], [opened]],
    ['decrypt', 'answers with an error', [loggedIn()], [html(502)]],
    ['decrypt', 'hangs', [hang, loggedIn()], [hang]]
  ])('gives up on a %s that %s', async (step, _, login, open) => {
    const calls = script(login, open);
    const { error, ms } = await settle();

    expect(error?.message).toMatch(
      new RegExp(
        `^Infisical KMS ${step} failed: (502|timed out), gave up after 90 seconds$`
      )
    );
    expect(ms).toBeGreaterThan(80_000);
    expect(ms).toBeLessThanOrEqual(90_100);
    expect(calls.length).toBeGreaterThan(5);
    expect(calls.length).toBeLessThan(50);
  });

  it('asks again within 5 seconds, later each time at first', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(1);
    const calls = script([html(502)]);
    await settle();

    const gaps = calls.slice(1).map((c, i) => Math.round(c.at - calls[i].at));
    expect(gaps.slice(0, 6)).toEqual([500, 1000, 2000, 4000, 5000, 5000]);
  });

  it.each([
    ['401', own(401, 'UnauthorizedError')],
    ["a proxy's 401", html(401)],
    ['403', own(403, 'ForbiddenRequestError')],
    ['400', own(400, 'BadRequestError')],
    ['404', own(404, 'Not Found')]
  ])('never retries a login refused with %s', async (_, refusal) => {
    const calls = script([refusal]);
    const { error, ms } = await settle();

    expect(error?.message).toMatch(/^Infisical KMS login failed: 4\d\d$/);
    expect(ms).toBeLessThanOrEqual(100);
    expect(steps(calls)).toEqual([LOGIN]);
    expect(warn).not.toHaveBeenCalled();
  });

  it('does not retry a decrypt that Infisical refuses', async () => {
    const calls = script([loggedIn()], [own(400, 'BadRequestError')]);
    const { error } = await settle();

    expect(error?.message).toBe('Infisical KMS decrypt failed: 400');
    expect(steps(calls)).toEqual([LOGIN, DECRYPT]);
  });

  it('logs in again when the token expired during an outage', async () => {
    const calls = script(
      [loggedIn('old'), loggedIn('new')],
      [html(502), own(403, 'TokenError'), opened]
    );
    const { error } = await settle();

    expect(error).toBeUndefined();
    expect(calls.map((c) => c.token)).toEqual([
      null,
      'Bearer old',
      'Bearer old',
      null,
      'Bearer new'
    ]);
  });

  it('stops when a new token is refused as well', async () => {
    const calls = script([loggedIn()], [own(403, 'TokenError')]);
    const { error } = await settle();

    expect(error?.message).toBe('Infisical KMS decrypt failed: 403');
    expect(steps(calls)).toEqual([LOGIN, DECRYPT, LOGIN, DECRYPT]);
  });

  it('shares one attempt between concurrent calls, but no failure', async () => {
    const calls = script([own(401, 'UnauthorizedError'), loggedIn()]);
    const both = await Promise.allSettled([
      loadEncryptionKey(),
      loadEncryptionKey()
    ]);
    expect(both.map((r) => r.status)).toEqual(['rejected', 'rejected']);
    expect(calls).toHaveLength(1);

    await loadEncryptionKey();
    expect(steps(calls)).toEqual([LOGIN, LOGIN, DECRYPT]);
  });

  it.each([
    ['the server text', [html(502)], [opened]],
    ['a refusal', [own(401, 'UnauthorizedError')], [opened]],
    ['a connection error', [refusedConnection], [opened]],
    [
      'a cut-off key',
      [loggedIn('secret-token')],
      [
        () =>
          Promise.resolve(
            new Response(`{"plaintext":"${KEY.toString('base64')}`)
          )
      ]
    ],
    [
      'a token that is no header value',
      [loggedIn('secret-token\nx')],
      [
        (init: RequestInit) => {
          new Headers(init.headers);
          return Promise.resolve(new Response());
        }
      ]
    ]
  ])('keeps %s out of errors and logs', async (_, login, open) => {
    script(login, open);
    const { error } = await settle();

    const shown = inspect([error, warn.mock.calls], { depth: null });
    expect(error).toBeDefined();
    expect(error?.cause).toBeUndefined();
    for (const secret of [
      'server text',
      'secret-token',
      'client-secret',
      'client-id',
      'wrapped-ciphertext',
      KEY.toString('base64').slice(0, 8)
    ]) {
      expect(shown).not.toContain(secret);
    }
  });
});

it.each(['infisical:8080', 'not a url', 'http://user:pw@infisical:8080'])(
  'refuses the address %s without repeating it',
  async (url) => {
    const calls = stubKms();
    process.env.INFISICAL_KMS_URL = url;
    const error = await loadEncryptionKey().catch((e: Error) => e);

    expect(String(error)).toBe(
      'Error: INFISICAL_KMS_URL must be an http or https URL without credentials'
    );
    expect(calls).toHaveLength(0);
  }
);
