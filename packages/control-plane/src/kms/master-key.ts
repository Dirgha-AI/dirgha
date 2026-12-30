/**
 * Master-key custody: resolve the AES-256-GCM master key from the environment
 * or unwrap it from a KMS/HSM-wrapped ciphertext, and rotate it by re-wrapping
 * every secret sealed under it (workspace signing keys, SIEM sink secrets,
 * TOTP secrets, OAuth tokens, automation webhook signing secrets and sealed
 * MCP environment values).
 *
 * The master key is never logged and never written to the database in
 * plaintext. With `DIRGHA_KMS_PROVIDER=aws-kms` the root of trust is the KMS
 * CMK: the wrapped master key can sit in a secret manager or environment
 * variable, and only a successful KMS `Decrypt` at startup yields the key.
 * A KMS outage therefore fails closed — the server refuses to start rather
 * than falling back to a plaintext key. Running on the plaintext environment
 * key while the provider is set requires an explicit
 * `DIRGHA_KMS_ALLOW_PLAINTEXT=1`, and the resolved source is reported so the
 * startup banner never claims KMS custody for a plaintext key.
 */

import { randomBytes } from "node:crypto";
import type { AppConfig } from "../config.ts";
import type { Repository } from "../db/repository.ts";
import { decryptSecret, encryptSecret } from "../lib/crypto.ts";
import { createKmsClient, KmsError } from "./client.ts";
import type { KmsConfig } from "./config.ts";

export const MASTER_KEY_ENCRYPTION_CONTEXT: Record<string, string> = { "dirgha:purpose": "master-key" };

export interface ResolvedMasterKey {
  masterKey: string | null;
  source: "env" | "kms";
  kekId: string | null;
}

function decodeWrapped(value: string): Buffer {
  const trimmed = value.trim();
  if (trimmed.length === 0) throw new Error("DIRGHA_MASTER_KEY_CIPHERTEXT is empty");
  const bytes = Buffer.from(trimmed, "base64");
  if (bytes.length === 0) throw new Error("DIRGHA_MASTER_KEY_CIPHERTEXT is not valid base64");
  return bytes;
}

/**
 * Resolve the master key for a config. With KMS configured and a wrapped
 * ciphertext present, the ciphertext is unwrapped through KMS; any KMS error
 * propagates so startup fails closed.
 */
export async function resolveMasterKey(
  config: AppConfig,
  fetchImpl: typeof fetch = fetch,
): Promise<ResolvedMasterKey> {
  const kms = config.kms;
  if (!kms) return { masterKey: config.masterKey, source: "env", kekId: null };
  if (kms.wrappedMasterKey) {
    const client = createKmsClient(kms, fetchImpl);
    try {
      const decrypted = await client.decrypt(decodeWrapped(kms.wrappedMasterKey), MASTER_KEY_ENCRYPTION_CONTEXT);
      const masterKey = decrypted.plaintext.toString("utf8");
      if (masterKey.trim().length === 0) {
        throw new KmsError("KMS returned an empty master key", { code: "kms_empty_master_key" });
      }
      return { masterKey, source: "kms", kekId: kms.keyId };
    } catch (error) {
      if (error instanceof KmsError) {
        throw new KmsError(`master key could not be unwrapped from KMS: ${error.message}`, {
          status: error.status,
          code: error.code,
          retryable: error.retryable,
        });
      }
      throw error;
    }
  }
  if (config.masterKey) {
    if (!kms.allowPlaintextFallback) {
      throw new Error(
        "DIRGHA_KMS_PROVIDER is set without DIRGHA_MASTER_KEY_CIPHERTEXT; set DIRGHA_KMS_ALLOW_PLAINTEXT=1 to run on the plaintext DIRGHA_MASTER_KEY",
      );
    }
    return { masterKey: config.masterKey, source: "env", kekId: kms.keyId };
  }
  throw new Error(
    "DIRGHA_KMS_PROVIDER is set but neither DIRGHA_MASTER_KEY_CIPHERTEXT nor DIRGHA_MASTER_KEY provides a master key",
  );
}

/** Return a copy of `config` with the resolved master key and its source in memory. */
export async function withResolvedMasterKey(
  config: AppConfig,
  fetchImpl: typeof fetch = fetch,
): Promise<AppConfig> {
  const resolved = await resolveMasterKey(config, fetchImpl);
  return { ...config, masterKey: resolved.masterKey, masterKeySource: resolved.source };
}

/** Wrap a plaintext master key under the configured KMS CMK. Returns base64 ciphertext. */
export async function wrapMasterKey(
  kms: KmsConfig,
  masterKey: string,
  fetchImpl: typeof fetch = fetch,
): Promise<string> {
  const client = createKmsClient(kms, fetchImpl);
  const result = await client.encrypt(Buffer.from(masterKey, "utf8"), MASTER_KEY_ENCRYPTION_CONTEXT);
  return result.ciphertextBlob.toString("base64");
}

/**
 * Re-encrypt every secret sealed under the master key from `oldMasterKey` to
 * `newMasterKey` in one transaction. Any ciphertext that does not decrypt
 * under the old key aborts the whole rewrap, so the database is never left
 * half-rotated.
 */
export function rewrapWorkspaceKeys(
  repo: Repository,
  oldMasterKey: string,
  newMasterKey: string,
): { total: number; byTable: Record<string, number> } {
  return repo.rewrapSealedSecrets((ciphertext) =>
    encryptSecret(decryptSecret(ciphertext, oldMasterKey), newMasterKey),
  );
}

export interface RotateMasterKeyResult {
  /** The new master key. Callers must hand it to their secret store; never log it. */
  masterKey: string;
  /** Base64 KMS ciphertext when KMS is configured, otherwise null. */
  wrappedMasterKey: string | null;
  /** Number of sealed rows re-encrypted across every sealed-secret table. */
  rewrapped: number;
  /** Rows re-encrypted per table; tables with nothing to rewrap are omitted. */
  rewrappedByTable: Record<string, number>;
}

/**
 * Master-key rotation drill: mint a new 256-bit master key (or use the one
 * supplied), re-wrap every sealed secret under it (workspace keys, SIEM sink
 * secrets, TOTP secrets, OAuth tokens, automation signing secrets and MCP
 * environment values), and — when KMS is configured — wrap the new master key
 * under the KMS CMK. The old master key stops decrypting anything once this
 * returns.
 */
export async function rotateMasterKey(input: {
  repo: Repository;
  oldMasterKey: string;
  newMasterKey?: string;
  kms?: KmsConfig;
  fetchImpl?: typeof fetch;
}): Promise<RotateMasterKeyResult> {
  const next = input.newMasterKey ?? randomBytes(32).toString("hex");
  if (next.trim().length === 0) throw new Error("new master key must not be empty");
  if (next === input.oldMasterKey) throw new Error("new master key must differ from the old master key");
  // Wrap first: if the KMS refuses, the database is still on the old master
  // key and nothing has changed. The rewrap itself is one transaction.
  const wrappedMasterKey = input.kms
    ? await wrapMasterKey(input.kms, next, input.fetchImpl ?? fetch)
    : null;
  const { total, byTable } = rewrapWorkspaceKeys(input.repo, input.oldMasterKey, next);
  return { masterKey: next, wrappedMasterKey, rewrapped: total, rewrappedByTable: byTable };
}
