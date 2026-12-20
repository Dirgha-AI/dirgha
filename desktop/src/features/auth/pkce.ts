/**
 * PKCE (RFC 7636) primitives and the random material around them.
 *
 * Randomness and hashing sit behind `CryptoAdapter` so a test can drive exact
 * verifier bytes, and so the flow never assumes which runtime it is in. The
 * default adapter uses Web Crypto, which both the Tauri webview and Node 22
 * expose; when it is missing the flow fails closed instead of falling back to
 * `Math.random`.
 */

import { SsoError } from "./errors";

export interface CryptoAdapter {
  /** Cryptographically secure bytes; must never throw for lengths 1..64. */
  randomBytes(length: number): Uint8Array;
  /** SHA-256 over the UTF-8 bytes of `text`. */
  sha256(text: string): Promise<Uint8Array>;
}

function webCrypto(): Crypto {
  const source = (globalThis as { crypto?: Crypto }).crypto;
  if (!source) throw new SsoError("unsupported", "no Web Crypto in this runtime");
  return source;
}

export function createWebCryptoAdapter(): CryptoAdapter {
  return {
    randomBytes(length) {
      if (!Number.isInteger(length) || length <= 0) {
        throw new SsoError("unsupported", "invalid random length");
      }
      const crypto = webCrypto();
      if (typeof crypto.getRandomValues !== "function") {
        throw new SsoError("unsupported", "no secure random source");
      }
      return crypto.getRandomValues(new Uint8Array(length));
    },
    async sha256(text) {
      const subtle = webCrypto().subtle;
      if (!subtle) throw new SsoError("unsupported", "no digest in this runtime");
      const digest = await subtle.digest(
        "SHA-256",
        new TextEncoder().encode(text),
      );
      return new Uint8Array(digest);
    },
  };
}

const BASE64URL_ALPHABET = /^[A-Za-z0-9_-]*$/;

export function base64UrlEncode(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary)
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");
}

/** Base64url per RFC 4648 §5, unpadded, and nothing else. */
export function isBase64Url(value: string): boolean {
  return value.length > 0 && BASE64URL_ALPHABET.test(value) && value.length % 4 !== 1;
}

/** 43..128 chars of the RFC 7636 unreserved set. */
export function isValidPkceVerifier(verifier: string): boolean {
  return /^[A-Za-z0-9\-._~]{43,128}$/.test(verifier);
}

export interface PkcePair {
  verifier: string;
  challenge: string;
  method: "S256";
}

/** 32 random bytes encode to a 43-character verifier. */
export const PKCE_VERIFIER_BYTES = 32;

export async function createPkcePair(
  adapter: CryptoAdapter = createWebCryptoAdapter(),
  byteLength: number = PKCE_VERIFIER_BYTES,
): Promise<PkcePair> {
  const verifier = base64UrlEncode(adapter.randomBytes(byteLength));
  if (!isValidPkceVerifier(verifier)) {
    throw new SsoError("unsupported", "generated verifier is out of spec");
  }
  const challenge = base64UrlEncode(await adapter.sha256(verifier));
  return { verifier, challenge, method: "S256" };
}

/** A state or nonce: 32 random bytes, base64url. */
export function randomToken(
  adapter: CryptoAdapter = createWebCryptoAdapter(),
  byteLength = 32,
): string {
  return base64UrlEncode(adapter.randomBytes(byteLength));
}

/**
 * Compare two protocol strings without an early exit, so a mismatch costs the
 * same as a match. Both sides are protocol values, not passwords, but state
 * is an authorization-relevant secret and should be compared this way.
 */
export function secureEqual(left: string, right: string): boolean {
  if (typeof left !== "string" || typeof right !== "string") return false;
  const length = Math.max(left.length, right.length);
  let difference = left.length ^ right.length;
  for (let index = 0; index < length; index += 1) {
    difference |=
      (left.charCodeAt(index) | 0) ^ (right.charCodeAt(index) | 0);
  }
  return difference === 0;
}
