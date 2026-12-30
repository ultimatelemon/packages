// The platform's startup probe allows 120 seconds; the rest is for migrations
// and the server's own start.
const TOTAL_MS = 90_000;
const REQUEST_MS = 10_000;
const FIRST_DELAY_MS = 500;
const MAX_DELAY_MS = 5_000;

export interface KmsSettings {
  url: string;
  clientId: string;
  clientSecret: string;
  keyId: string;
}

// `reason` ends up in errors and logs, so it is never the server's text, which
// can repeat what was sent.
type Answer =
  | { value: string }
  | { failure: 'outage' | 'token' | 'refused'; reason: string };

/**
 * Logs in and decrypts `ciphertext`. Outages are retried for at most 90
 * seconds in total; what Infisical itself refuses fails at once.
 */
export async function kmsDecrypt(
  kms: KmsSettings,
  ciphertext: string
): Promise<string> {
  const deadline = performance.now() + TOTAL_MS;
  let token: string | undefined;
  let renewed = false;
  let outages = 0;

  for (;;) {
    const step = token === undefined ? 'login' : 'decrypt';
    const timeoutMs = Math.min(REQUEST_MS, deadline - performance.now());
    const answer =
      token === undefined
        ? await post(
            `${kms.url}/api/v1/auth/universal-auth/login`,
            { clientId: kms.clientId, clientSecret: kms.clientSecret },
            'accessToken',
            timeoutMs
          )
        : await post(
            `${kms.url}/api/v1/kms/keys/${encodeURIComponent(kms.keyId)}/decrypt`,
            { ciphertext },
            'plaintext',
            timeoutMs,
            token
          );

    if ('value' in answer) {
      if (step === 'decrypt') return answer.value;
      token = answer.value;
      continue;
    }

    // The token can expire while decrypting is retried. Once: a new token that
    // is refused as well is no matter of expiry.
    if (step === 'decrypt' && answer.failure === 'token' && !renewed) {
      renewed = true;
      token = undefined;
      continue;
    }

    const problem = `Infisical KMS ${step} failed: ${answer.reason}`;
    // Never retry a refused login: Infisical locks an identity out after a few.
    if (answer.failure !== 'outage') throw new Error(problem);

    const delay = backoff(outages);
    if (performance.now() + delay >= deadline) {
      throw new Error(`${problem}, gave up after ${TOTAL_MS / 1000} seconds`);
    }
    if (outages === 0) {
      console.warn(`${problem}, retrying for ${TOTAL_MS / 1000} seconds`);
    }
    outages++;
    await new Promise((resolve) => setTimeout(resolve, delay));
  }
}

async function post(
  url: string,
  body: object,
  field: 'accessToken' | 'plaintext',
  timeoutMs: number,
  token?: string
): Promise<Answer> {
  const headers: Record<string, string> = {
    'content-type': 'application/json'
  };
  if (token) headers.authorization = `Bearer ${token}`;

  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: abort.signal
    });
    const answer = await readObject(res);
    if (!res.ok) {
      return {
        failure: failureOf(res.status, answer),
        reason: String(res.status)
      };
    }
    const value = answer[field];
    if (typeof value === 'string' && value) return { value };
    return {
      failure: 'outage',
      reason: abort.signal.aborted ? 'timed out' : 'unexpected answer'
    };
  } catch (error) {
    return {
      failure: 'outage',
      reason: abort.signal.aborted ? 'timed out' : noAnswer(error)
    };
  } finally {
    clearTimeout(timer);
  }
}

async function readObject(res: Response): Promise<Record<string, unknown>> {
  const body: unknown = await res.json().catch(() => undefined);
  return typeof body === 'object' && body !== null
    ? (body as Record<string, unknown>)
    : {};
}

function failureOf(
  status: number,
  body: Record<string, unknown>
): 'outage' | 'token' | 'refused' {
  if (status === 401) return 'token';
  if (status === 429 || status >= 500) return 'outage';
  // A proxy answers 4xx too while Infisical is away. Infisical's own errors
  // always carry both fields.
  if (body.error == null || body.message == null) return 'outage';
  // Infisical answers 403 for a token that expired or does not verify.
  return status === 403 && body.error === 'TokenError' ? 'token' : 'refused';
}

// Only the code: the message of a fetch error can hold a header or the URL.
function noAnswer(error: unknown): string {
  const code = (error as { cause?: { code?: unknown } } | null)?.cause?.code;
  return typeof code === 'string' && /^[A-Z][A-Z\d_]*$/.test(code)
    ? `no answer (${code})`
    : 'no answer';
}

// Half of it random, so apps that restarted together do not ask together.
function backoff(outages: number): number {
  const delay = Math.min(FIRST_DELAY_MS * 2 ** outages, MAX_DELAY_MS);
  return delay / 2 + (Math.random() * delay) / 2;
}
