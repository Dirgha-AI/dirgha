/**
 * Adapter contracts for migrating module-local keys onto Dirgha ID.
 *
 * `IdentityAdapter<Native>` is the single-key bridge each module implements:
 * it converts its native key material to the canonical Dirgha ID material
 * (did:key + key_id + raw Ed25519 public/private base64) and back. Migration
 * guidance for the other modules:
 *
 *   - Dirgha host keys: `hostKeyAdapter` below (raw 32-byte hex seed + hex
 *     public key, as used by `host_exec` / `dirgha-hostd`).
 *   - Dirgha Science receipt trust store: `scienceTrustStoreAdapter` below
 *     reads/writes the shared `dirgha.trust-store/v1` JSON shape.
 *   - Dirgha Mail did:key identities: adapt its DID + key record to
 *     `IdentityKeyMaterial`; note its current secp256k1/P-256 encodings are
 *     not Ed25519 and must stay in its own module until an Ed25519 key type
 *     is adopted (no cross-algorithm coercion here).
 *   - Dirgha Guard (Lokahi) / Dirgha Witness (Hetu): wrap their Ed25519 PEM
 *     or seed keys via `toIdentity`/`fromIdentity`; verification stays
 *     offline and trust decisions move to the shared TrustStore.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { readFile, writeFile, mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import {
  decodeEd25519DidKey,
  encodeEd25519DidKey,
} from "./did-key.js";
import {
  buildIdentityKeyRecord,
  deriveEd25519PublicKey,
  exportIdentityKey,
  importIdentityKey,
  normalizeIdentityPublicKey,
  normalizeEd25519Seed,
  type IdentityKeyBundle,
  type IdentityKeyRecord,
} from "./keys.js";
import { TrustStore, type TrustStoreError } from "./trust-store.js";

/** Canonical single-key material exchanged with adapters. */
export interface IdentityKeyMaterial {
  keyId: string;
  did: string;
  algorithm: "Ed25519";
  /** Standard base64 of the raw 32-byte Ed25519 public key. */
  publicKey: string;
  /** Standard base64 of the raw 32-byte seed, when the caller holds it. */
  privateKey?: string;
  createdAt?: string;
}

export interface IdentityAdapter<Native> {
  readonly name: string;
  readonly description: string;
  toIdentity(native: Native): IdentityKeyMaterial | Promise<IdentityKeyMaterial>;
  fromIdentity(material: IdentityKeyMaterial): Native | Promise<Native>;
}

function materialFromRecord(record: IdentityKeyRecord): IdentityKeyMaterial {
  const bundle = exportIdentityKey(record, { includePrivate: record.privateKey !== undefined });
  return {
    keyId: record.keyId,
    did: record.did,
    algorithm: "Ed25519",
    publicKey: bundle.public_key,
    ...(bundle.private_key !== undefined ? { privateKey: bundle.private_key } : {}),
    createdAt: record.createdAt,
  };
}

function recordFromMaterial(material: IdentityKeyMaterial): IdentityKeyRecord {
  const bundle: IdentityKeyBundle = {
    schema: "dirgha.identity.key/v1",
    key_id: material.keyId,
    did: material.did,
    algorithm: material.algorithm,
    public_key: material.publicKey,
    ...(material.privateKey !== undefined ? { private_key: material.privateKey } : {}),
    ...(material.createdAt !== undefined ? { created_at: material.createdAt } : {}),
  };
  return importIdentityKey(bundle);
}

/** Native key shape of existing Dirgha host keys (hex seed / hex public key). */
export interface HostKeyMaterial {
  privateKeyHex?: string;
  publicKeyHex?: string;
}

/**
 * Concrete adapter for existing Dirgha host key files: a 32-byte hex seed
 * (`client.key` / sealed host key material) and/or 32-byte hex public key
 * (`host.pub`). Preserves the exact raw key bytes; no format conversion.
 */
export const hostKeyAdapter: IdentityAdapter<HostKeyMaterial> = {
  name: "dirgha-host-key-v1",
  description:
    "Existing Dirgha host-exec Ed25519 keys: 32-byte hex seed and/or 32-byte hex public key.",
  toIdentity(native) {
    if (!native || (native.privateKeyHex === undefined && native.publicKeyHex === undefined)) {
      throw new Error("host key adapter: privateKeyHex or publicKeyHex is required");
    }
    let record: IdentityKeyRecord;
    if (native.privateKeyHex !== undefined) {
      const seed = normalizeEd25519Seed(native.privateKeyHex);
      const derived = deriveEd25519PublicKey(seed);
      if (native.publicKeyHex !== undefined) {
        const declared = normalizeIdentityPublicKey(native.publicKeyHex);
        if (!declared.equals(derived)) {
          throw new Error("host key adapter: privateKeyHex does not match publicKeyHex");
        }
      }
      record = buildIdentityKeyRecord(derived, { privateKey: seed, verifyPrivateKey: false });
    } else {
      const publicKey = normalizeIdentityPublicKey(native.publicKeyHex!);
      record = buildIdentityKeyRecord(publicKey);
    }
    return materialFromRecord(record);
  },
  fromIdentity(material) {
    const record = recordFromMaterial(material);
    return {
      publicKeyHex: record.publicKeyHex,
      ...(record.privateKey ? { privateKeyHex: record.privateKey.toString("hex") } : {}),
    };
  },
};

/** Native shape of the shared `dirgha.trust-store/v1` JSON document. */
export interface ScienceTrustStoreV1 {
  schema: "dirgha.trust-store/v1";
  keys: Array<Record<string, unknown>>;
}

/**
 * Concrete trust-store file adapter for the shared `dirgha.trust-store/v1`
 * format used by receipt verification in Dirgha Science. Parsing accepts both
 * the base v1 shape and Dirgha ID's extended fields; serialising defaults to
 * the strict v1 subset and fails closed if extended state would be lost.
 */
export const scienceTrustStoreAdapter = {
  name: "science-trust-store-v1",
  description:
    "Shared dirgha.trust-store/v1 JSON shape (Ed25519 keys by key_id, base64 raw public keys).",
  parse(data: unknown): TrustStore {
    return TrustStore.fromDict(data);
  },
  parseJson(text: string): TrustStore {
    let data: unknown;
    try {
      data = JSON.parse(text);
    } catch (error) {
      throw new Error(
        `science trust store adapter: invalid JSON: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    return TrustStore.fromDict(data);
  },
  serialize(
    store: TrustStore,
    options: { allowDroppingAuditRecords?: boolean } = {},
  ): string {
    return `${JSON.stringify(store.toScienceCompatibleDict(options), null, 2)}\n`;
  },
  async readFile(path: string): Promise<TrustStore> {
    return TrustStore.fromDict(JSON.parse(await readFile(path, "utf8")));
  },
  async writeFile(
    path: string,
    store: TrustStore,
    options: { allowDroppingAuditRecords?: boolean } = {},
  ): Promise<void> {
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    await writeFile(path, this.serialize(store, options), {
      encoding: "utf8",
      mode: 0o600,
    });
  },
};

export { decodeEd25519DidKey, encodeEd25519DidKey };
export type { TrustStoreError };
