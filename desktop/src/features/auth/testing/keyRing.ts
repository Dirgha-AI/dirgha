/**
 * The signing keys a provider publishes, and the ones it has retired.
 *
 * A real provider does not sign with one key forever: it rotates, keeps the
 * previous key in the JWKS while tokens signed with it age out, and drops a
 * retired key from the document even though a stale token may still name it in
 * its header. This ring models exactly that, so the client's `kid` lookup and
 * its single refetch after a signature failure are proven against a genuine
 * rotation rather than a stub that always returns the right key.
 */

import { createSign, generateKeyPairSync, type KeyObject } from "node:crypto";

export interface SigningKey {
  readonly kid: string;
  readonly privateKey: KeyObject;
  /** The public half as a JWK, ready to publish. */
  readonly jwk: Record<string, unknown>;
}

export interface KeyRing {
  /** The key new ID tokens are signed with. */
  active(): SigningKey;
  /** Keys the JWKS lists right now, newest first. */
  published(): SigningKey[];
  /** Keys kept in memory but no longer published. */
  retired(): SigningKey[];
  /** Mint a new active key; the old one stays published for one overlap. */
  rotate(): SigningKey;
  /** Stop publishing `kid` without losing the ability to sign with it. */
  retire(kid: string): boolean;
  /** Compact JWS over `claims` with `key`. */
  sign(key: SigningKey, header: Record<string, unknown>, claims: Record<string, unknown>): string;
}

function mint(kid: string): SigningKey {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", {
    modulusLength: 2048,
  });
  return {
    kid,
    privateKey,
    jwk: {
      ...(publicKey.export({ format: "jwk" }) as Record<string, unknown>),
      kid,
      alg: "RS256",
      use: "sig",
    },
  };
}

function base64Url(value: object): string {
  return Buffer.from(JSON.stringify(value)).toString("base64url");
}

export function createKeyRing(prefix = "test-key"): KeyRing {
  let generation = 1;
  /** Newest first; the head is the active key. */
  const keys: SigningKey[] = [mint(`${prefix}-${generation}`)];
  const withdrawn = new Set<string>();

  return {
    active: () => keys[0],
    published: () =>
      keys.slice(0, 2).filter((key) => !withdrawn.has(key.kid)),
    retired: () => keys.filter((key) => withdrawn.has(key.kid)),
    rotate() {
      generation += 1;
      const next = mint(`${prefix}-${generation}`);
      keys.unshift(next);
      return next;
    },
    retire(kid) {
      const known = keys.some((key) => key.kid === kid);
      if (known) withdrawn.add(kid);
      return known;
    },
    sign(key, header, claims) {
      const input = `${base64Url(header)}.${base64Url(claims)}`;
      const signature = createSign("RSA-SHA256")
        .update(input)
        .sign(key.privateKey)
        .toString("base64url");
      return `${input}.${signature}`;
    },
  };
}
