/**
 * Per-workspace Ed25519 signing keys.
 *
 * The private key never exists anywhere but process memory: it is stored
 * AES-256-GCM encrypted under `config.masterKey`. When no master key is
 * configured the workspace has no key at all and every signing path fails
 * closed with 503 `master_key_unconfigured` — a plaintext private key is never
 * written to the database.
 */

import { createPublicKey } from "node:crypto";
import type { AppConfig } from "../config.ts";
import type { Repository } from "../db/repository.ts";
import { ApiError } from "../http/errors.ts";
import { decryptSecret, encryptSecret, fingerprintOfPublicKey, generateEd25519Keypair } from "../lib/crypto.ts";

export const KEY_ALGORITHM = "Ed25519/AES-256-GCM";

export interface WorkspacePublicKey {
  publicKeyPem: string;
  keyFingerprint: string;
  algorithm: string;
  createdAt: string;
}

export function masterKeyUnconfigured(): ApiError {
  return new ApiError(
    503,
    "master_key_unconfigured",
    "DIRGHA_MASTER_KEY is not configured; signing is disabled on this deployment",
  );
}

function requireMasterKey(config: AppConfig): string {
  if (!config.masterKey) throw masterKeyUnconfigured();
  return config.masterKey;
}

function publicPemFromPrivate(privateKeyPem: string): string {
  return createPublicKey(privateKeyPem).export({ type: "spki", format: "pem" }) as string;
}

/** Return the workspace public key, minting the keypair on first use. */
export function getOrCreateKey(
  repo: Repository,
  config: AppConfig,
  workspaceId: string,
  now: Date = new Date(),
): WorkspacePublicKey {
  const masterKey = requireMasterKey(config);
  const existing = repo.workspaceKey(workspaceId);
  if (existing) {
    return {
      publicKeyPem: existing.publicKeyPem,
      keyFingerprint: existing.keyFingerprint,
      algorithm: existing.algorithm,
      createdAt: existing.createdAt,
    };
  }

  const keypair = generateEd25519Keypair();
  const row = repo.saveWorkspaceKey({
    workspaceId,
    publicKeyPem: keypair.publicKeyPem,
    privateKeyCiphertext: encryptSecret(keypair.privateKeyPem, masterKey),
    keyFingerprint: keypair.keyFingerprintSha256,
    algorithm: KEY_ALGORITHM,
    createdAt: now.toISOString(),
  });
  return {
    publicKeyPem: row.publicKeyPem,
    keyFingerprint: row.keyFingerprint,
    algorithm: row.algorithm,
    createdAt: row.createdAt,
  };
}

/**
 * Decrypt the workspace private key. Returns undefined when the workspace has
 * no key yet; throws 503 when the master key is missing and 500 when the stored
 * ciphertext no longer matches the stored public key.
 */
export function loadPrivateKey(repo: Repository, config: AppConfig, workspaceId: string): string | undefined {
  const masterKey = requireMasterKey(config);
  const row = repo.workspaceKey(workspaceId);
  if (!row) return undefined;

  let privateKeyPem: string;
  try {
    privateKeyPem = decryptSecret(row.privateKeyCiphertext, masterKey);
  } catch {
    throw new ApiError(
      500,
      "workspace_key_unreadable",
      "Stored workspace key cannot be decrypted with the configured master key",
    );
  }
  if (fingerprintOfPublicKey(publicPemFromPrivate(privateKeyPem)) !== row.keyFingerprint) {
    throw new ApiError(500, "workspace_key_mismatch", "Stored workspace key does not match its recorded fingerprint");
  }
  return privateKeyPem;
}
