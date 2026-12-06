import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

/**
 * Credential vault. AES-256-GCM from Node's platform crypto — the standard,
 * audited primitive. We never hand-roll cryptography.
 *
 * Each record is bound to its provider + connection via AAD, so ciphertext
 * cannot be transplanted between connections. The key is supplied by the
 * operator (32 bytes, hex or base64) and never touches disk here.
 */
export class VaultError extends Error {
  constructor(message) {
    super(message);
    this.name = 'VaultError';
    this.code = 'VAULT_ERROR';
  }
}

/** Parse a 32-byte key from 64-char hex or base64. Throws on anything else. */
export function parseKey(value) {
  if (typeof value !== 'string' || value.length === 0) {
    throw new VaultError('vault key is required (32 bytes as hex or base64)');
  }
  let buf;
  if (/^[0-9a-fA-F]{64}$/.test(value)) {
    buf = Buffer.from(value, 'hex');
  } else {
    buf = Buffer.from(value, 'base64');
  }
  if (buf.length !== 32) {
    throw new VaultError('vault key must decode to exactly 32 bytes');
  }
  return buf;
}

export function createVault(key) {
  const keyBuf = Buffer.isBuffer(key) ? key : parseKey(key);

  function encrypt(plaintext, aad) {
    if (typeof plaintext !== 'string') throw new VaultError('plaintext must be a string');
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', keyBuf, iv, { authTagLength: 16 });
    cipher.setAAD(Buffer.from(String(aad), 'utf8'));
    const data = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
    return {
      v: 1,
      alg: 'aes-256-gcm',
      iv: iv.toString('base64'),
      tag: cipher.getAuthTag().toString('base64'),
      data: data.toString('base64'),
    };
  }

  function decrypt(record, aad) {
    if (!record || record.alg !== 'aes-256-gcm' || record.v !== 1) {
      throw new VaultError('unsupported ciphertext record');
    }
    try {
      const decipher = createDecipheriv(
        'aes-256-gcm',
        keyBuf,
        Buffer.from(record.iv, 'base64'),
        { authTagLength: 16 },
      );
      decipher.setAAD(Buffer.from(String(aad), 'utf8'));
      decipher.setAuthTag(Buffer.from(record.tag, 'base64'));
      const out = Buffer.concat([
        decipher.update(Buffer.from(record.data, 'base64')),
        decipher.final(),
      ]);
      return out.toString('utf8');
    } catch {
      throw new VaultError('decryption failed (wrong key, wrong binding, or tampered record)');
    }
  }

  return { encrypt, decrypt };
}

/** Constant-time bearer-token comparison for the gateway API token. */
export function tokenMatches(provided, expected) {
  if (typeof provided !== 'string' || typeof expected !== 'string') return false;
  if (provided.length === 0 || expected.length === 0) return false;
  const a = Buffer.from(provided);
  const b = Buffer.from(expected);
  if (a.length !== b.length) return false;
  // timingSafeEqual throws on length mismatch; lengths are equal here.
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) diff |= a[i] ^ b[i];
  return diff === 0;
}
