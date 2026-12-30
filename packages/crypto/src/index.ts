import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
  timingSafeEqual
} from 'node:crypto';
import { kmsDecrypt } from './kms.js';

const ALGORITHM = 'aes-256-gcm';
const VERSION = 'v1';
const KEY_BYTES = 32;
const IV_BYTES = 12;
const TAG_BYTES = 16;
const SEALED = /^v1\.[\w+/=-]+\.[\w+/=-]+\.[\w+/=-]*$/;

let cached: { raw: string; key: Buffer } | null = null;

// On globalThis, not in module scope: Next.js bundles instrumentation and route
// handlers separately, each with its own copy of this module.
const UNWRAPPED = Symbol.for('@ultimatelemon-eu/crypto.unwrappedKey');
const UNWRAPPING = Symbol.for('@ultimatelemon-eu/crypto.unwrapping');
const store = globalThis as {
  [UNWRAPPED]?: Buffer;
  [UNWRAPPING]?: Promise<void>;
};

// Read on first use, not at import, so builds without secrets still work.
function key(): Buffer {
  const raw = process.env.ENCRYPTION_KEY;
  if (!raw) {
    const unwrapped = store[UNWRAPPED];
    if (unwrapped) return unwrapped;
    if (process.env.ENCRYPTION_KEY_WRAPPED) {
      throw new Error(
        'ENCRYPTION_KEY_WRAPPED is set but not unwrapped: await loadEncryptionKey() at startup'
      );
    }
    throw new Error('ENCRYPTION_KEY is not set');
  }
  if (cached?.raw === raw) return cached.key;

  const key = parseKey(raw, 'ENCRYPTION_KEY');
  cached = { raw, key };
  return key;
}

function parseKey(base64: string, name: string): Buffer {
  const key = Buffer.from(base64, 'base64');
  if (key.length !== KEY_BYTES) {
    throw new Error(
      `${name} must be ${KEY_BYTES} bytes of base64, got ${key.length} bytes`
    );
  }
  return key;
}

const KMS_ENV = [
  'INFISICAL_KMS_URL',
  'INFISICAL_KMS_CLIENT_ID',
  'INFISICAL_KMS_CLIENT_SECRET',
  'INFISICAL_KMS_KEY_ID'
] as const;

/**
 * Unwraps ENCRYPTION_KEY_WRAPPED with Infisical KMS and keeps the key in
 * memory for encrypt/decrypt. Call once at startup, before serving requests.
 * Does nothing when ENCRYPTION_KEY is set, so a plain key still works.
 * Retries while Infisical is away and rejects after at most 90 seconds, or at
 * once when Infisical refuses. Concurrent calls share one attempt.
 */
export async function loadEncryptionKey(): Promise<void> {
  if (process.env.ENCRYPTION_KEY) {
    key();
    return;
  }
  const wrapped = process.env.ENCRYPTION_KEY_WRAPPED;
  if (!wrapped) throw new Error('ENCRYPTION_KEY is not set');

  const missing = KMS_ENV.filter((name) => !process.env[name]);
  if (missing.length > 0) {
    throw new Error(
      `ENCRYPTION_KEY_WRAPPED needs ${missing.join(', ')} to be set`
    );
  }
  const env = process.env as Record<(typeof KMS_ENV)[number], string>;
  const url = env.INFISICAL_KMS_URL.replace(/\/+$/, '');
  if (!isPlainHttpUrl(url)) {
    throw new Error(
      'INFISICAL_KMS_URL must be an http or https URL without credentials'
    );
  }

  store[UNWRAPPING] ??= kmsDecrypt(
    {
      url,
      clientId: env.INFISICAL_KMS_CLIENT_ID,
      clientSecret: env.INFISICAL_KMS_CLIENT_SECRET,
      keyId: env.INFISICAL_KMS_KEY_ID
    },
    wrapped
  )
    .then((plaintext) => {
      store[UNWRAPPED] = parseKey(plaintext, 'The unwrapped key');
    })
    .finally(() => {
      delete store[UNWRAPPING];
    });
  return store[UNWRAPPING];
}

function isPlainHttpUrl(value: string): boolean {
  if (!URL.canParse(value)) return false;
  const { protocol, username, password } = new URL(value);
  return /^https?:$/.test(protocol) && !username && !password;
}

export interface SealOptions {
  /**
   * Bound into the tag but not stored: decrypting needs the same value, so a
   * sealed value copied to another row (another user's id) no longer opens.
   */
  context?: string;
}

export function encrypt(plaintext: string, options: SealOptions = {}): string {
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv(ALGORITHM, key(), iv, {
    authTagLength: TAG_BYTES
  });
  if (options.context !== undefined) {
    cipher.setAAD(Buffer.from(options.context, 'utf8'));
  }
  const data = Buffer.concat([
    cipher.update(plaintext, 'utf8'),
    cipher.final()
  ]);
  const tag = cipher.getAuthTag();
  return [VERSION, iv, tag, data].map(encode).join('.');
}

// Throws when the value was tampered with or sealed under another key.
export function decrypt(sealed: string, options: SealOptions = {}): string {
  if (!isEncrypted(sealed)) throw new Error('Not an encrypted value');
  const [, iv, tag, data] = sealed.split('.').map(decode);
  if (iv.length !== IV_BYTES || tag.length !== TAG_BYTES) {
    throw new Error('Not an encrypted value');
  }

  const decipher = createDecipheriv(ALGORITHM, key(), iv, {
    authTagLength: TAG_BYTES
  });
  if (options.context !== undefined) {
    decipher.setAAD(Buffer.from(options.context, 'utf8'));
  }
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(data), decipher.final()]).toString(
    'utf8'
  );
}

export function isEncrypted(value: unknown): value is string {
  return typeof value === 'string' && SEALED.test(value);
}

export function randomToken(bytes = 32): string {
  return randomBytes(bytes).toString('base64url');
}

export function sha256Hex(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

// Hashing first gives both sides the same length, so neither the comparison
// nor an early length check leaks how long the expected value is.
export function safeEqual(a: string, b: string): boolean {
  const left = createHash('sha256').update(a).digest();
  const right = createHash('sha256').update(b).digest();
  return timingSafeEqual(left, right);
}

function encode(part: string | Buffer): string {
  return typeof part === 'string' ? part : part.toString('base64url');
}

// Node's base64 decoder also reads base64url, so values written as either
// decrypt the same.
function decode(part: string): Buffer {
  return Buffer.from(part, 'base64');
}
