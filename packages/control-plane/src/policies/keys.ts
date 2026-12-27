/**
 * Per-workspace Ed25519 signing keys, versioned for rotation.
 *
 * The private key never exists anywhere but process memory: it is stored
 * AES-256-GCM encrypted under `config.masterKey` (which a KMS/HSM can hold
 * wrapped — see `../kms/master-key.ts`). When no master key is configured the
 * workspace has no key at all and every signing path fails closed with 503
 * `master_key_unconfigured` — a plaintext private key is never written to the
 * database.
 *
 * `workspace_keys` remains the active-key pointer every signing path reads.
 * `workspace_key_versions` keeps every key ever minted: rotating retires the
 * active version and mints a new one, so receipts signed before the rotation
 * still verify against the retired public key while new writes use the new
 * fingerprint. Revoking a retired version makes its receipts fail closed.
 */

import { createPublicKey } from "node:crypto";
import type { AppConfig } from "../config.ts";
import type { Repository } from "../db/repository.ts";
import { ApiError } from "../http/errors.ts";
import {
  decryptSecret,
  encryptSecret,
  fingerprintOfPublicKey,
  generateEd25519Keypair,
  newId,
  verifyCanonical,
} from "../lib/crypto.ts";
import type { WorkspaceKeyRow, WorkspaceKeyVersionRow } from "../types.ts";

export const KEY_ALGORITHM = "Ed25519/AES-256-GCM";

export interface WorkspacePublicKey {
  publicKeyPem: string;
  keyFingerprint: string;
  algorithm: string;
  createdAt: string;
}

export interface WorkspaceKeyVersionDto {
  id: string;
  version: number;
  publicKeyPem: string;
  keyFingerprint: string;
  algorithm: string;
  custody: string;
  status: "active" | "retired" | "revoked";
  createdAt: string;
  retiredAt: string | null;
  revokedAt: string | null;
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

function custodyLabel(config?: AppConfig): string {
  if (!config) return "local";
  // Trust the resolved source when present; hand-built configs without one
  // fall back to whether a KMS-wrapped ciphertext was configured.
  const kmsCustody = config.masterKeySource
    ? config.masterKeySource === "kms"
    : Boolean(config.kms?.wrappedMasterKey);
  return kmsCustody ? "kms-envelope" : "local";
}

function publicPemFromPrivate(privateKeyPem: string): string {
  return createPublicKey(privateKeyPem).export({ type: "spki", format: "pem" }) as string;
}

function toVersionDto(row: WorkspaceKeyVersionRow): WorkspaceKeyVersionDto {
  return {
    id: row.id,
    version: row.version,
    publicKeyPem: row.publicKeyPem,
    keyFingerprint: row.keyFingerprint,
    algorithm: row.algorithm,
    custody: row.custody,
    status: row.status,
    createdAt: row.createdAt,
    retiredAt: row.retiredAt,
    revokedAt: row.revokedAt,
  };
}

/** Make sure the active pointer has a matching version row (pre-versioning rows). */
function ensureVersionRow(repo: Repository, config: AppConfig | undefined, key: WorkspaceKeyRow): WorkspaceKeyVersionRow {
  const existing = repo.workspaceKeyVersionByFingerprint(key.workspaceId, key.keyFingerprint);
  if (existing) return existing;
  const version = repo.nextWorkspaceKeyVersion(key.workspaceId);
  return repo.insertWorkspaceKeyVersion({
    id: newId("wkv"),
    workspaceId: key.workspaceId,
    version,
    publicKeyPem: key.publicKeyPem,
    privateKeyCiphertext: key.privateKeyCiphertext,
    keyFingerprint: key.keyFingerprint,
    algorithm: key.algorithm,
    custody: custodyLabel(config),
    status: "active",
    createdAt: key.createdAt,
  });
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
    ensureVersionRow(repo, config, existing);
    return {
      publicKeyPem: existing.publicKeyPem,
      keyFingerprint: existing.keyFingerprint,
      algorithm: existing.algorithm,
      createdAt: existing.createdAt,
    };
  }

  const keypair = generateEd25519Keypair();
  const createdAt = now.toISOString();
  const ciphertext = encryptSecret(keypair.privateKeyPem, masterKey);
  const row = repo.transaction(() => {
    const saved = repo.saveWorkspaceKey({
      workspaceId,
      publicKeyPem: keypair.publicKeyPem,
      privateKeyCiphertext: ciphertext,
      keyFingerprint: keypair.keyFingerprintSha256,
      algorithm: KEY_ALGORITHM,
      createdAt,
    });
    repo.insertWorkspaceKeyVersion({
      id: newId("wkv"),
      workspaceId,
      version: repo.nextWorkspaceKeyVersion(workspaceId),
      publicKeyPem: saved.publicKeyPem,
      privateKeyCiphertext: saved.privateKeyCiphertext,
      keyFingerprint: saved.keyFingerprint,
      algorithm: saved.algorithm,
      custody: custodyLabel(config),
      status: "active",
      createdAt,
    });
    return saved;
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

export interface RotateWorkspaceKeyResult {
  active: WorkspaceKeyVersionDto;
  retired: WorkspaceKeyVersionDto | null;
  rotated: boolean;
}

/**
 * Rotate the workspace signing key: retire the active version, mint a new
 * Ed25519 keypair, and point `workspace_keys` at it. The retired public key
 * stays available for verifying receipts it signed. A workspace with no key
 * yet gets its first version (`rotated: false`).
 */
export function rotateWorkspaceKey(
  repo: Repository,
  config: AppConfig,
  workspaceId: string,
  now: Date = new Date(),
): RotateWorkspaceKeyResult {
  const masterKey = requireMasterKey(config);
  const nowIso = now.toISOString();
  const existing = repo.workspaceKey(workspaceId);
  if (!existing) {
    const created = getOrCreateKey(repo, config, workspaceId, now);
    const version = repo.workspaceKeyVersionByFingerprint(workspaceId, created.keyFingerprint) as WorkspaceKeyVersionRow;
    return { active: toVersionDto(version), retired: null, rotated: false };
  }

  const keypair = generateEd25519Keypair();
  const ciphertext = encryptSecret(keypair.privateKeyPem, masterKey);
  return repo.transaction(() => {
    const current = ensureVersionRow(repo, config, existing);
    if (current.status === "active") repo.retireWorkspaceKeyVersion(workspaceId, current.id, nowIso);
    const retired = repo.workspaceKeyVersionById(current.id) as WorkspaceKeyVersionRow;
    const saved = repo.saveWorkspaceKey({
      workspaceId,
      publicKeyPem: keypair.publicKeyPem,
      privateKeyCiphertext: ciphertext,
      keyFingerprint: keypair.keyFingerprintSha256,
      algorithm: KEY_ALGORITHM,
      createdAt: nowIso,
    });
    const inserted = repo.insertWorkspaceKeyVersion({
      id: newId("wkv"),
      workspaceId,
      version: repo.nextWorkspaceKeyVersion(workspaceId),
      publicKeyPem: saved.publicKeyPem,
      privateKeyCiphertext: saved.privateKeyCiphertext,
      keyFingerprint: saved.keyFingerprint,
      algorithm: saved.algorithm,
      custody: custodyLabel(config),
      status: "active",
      createdAt: nowIso,
    });
    return { active: toVersionDto(inserted), retired: toVersionDto(retired), rotated: true };
  });
}

export function listWorkspaceKeyVersions(
  repo: Repository,
  workspaceId: string,
  config?: AppConfig,
): WorkspaceKeyVersionDto[] {
  const active = repo.workspaceKey(workspaceId);
  if (active) ensureVersionRow(repo, config, active);
  return repo.listWorkspaceKeyVersions(workspaceId).map(toVersionDto);
}

export interface RevokeWorkspaceKeyResult {
  revoked: boolean;
  version: WorkspaceKeyVersionDto | null;
}

/**
 * Revoke a retired key version so receipts it signed stop verifying. The
 * active key cannot be revoked directly: rotate first, then revoke the
 * retired version. Revoking an already-revoked version is idempotent.
 */
export function revokeWorkspaceKey(
  repo: Repository,
  workspaceId: string,
  keyIdOrFingerprint: string,
  now: Date = new Date(),
): RevokeWorkspaceKeyResult {
  const byId = repo.workspaceKeyVersionById(keyIdOrFingerprint);
  const version =
    byId && byId.workspaceId === workspaceId
      ? byId
      : repo.workspaceKeyVersionByFingerprint(workspaceId, keyIdOrFingerprint);
  if (!version) return { revoked: false, version: null };
  if (version.status === "active") {
    throw new ApiError(
      409,
      "active_key_not_revocable",
      "Rotate the workspace key first; the active key cannot be revoked",
    );
  }
  if (version.status === "revoked") return { revoked: false, version: toVersionDto(version) };
  const changed = repo.revokeWorkspaceKeyVersion(workspaceId, version.id, now.toISOString());
  const updated = repo.workspaceKeyVersionById(version.id) as WorkspaceKeyVersionRow;
  return { revoked: changed, version: toVersionDto(updated) };
}

export interface WorkspaceSignatureVerification {
  valid: boolean;
  reason?: string;
  keyFingerprint?: string;
  status?: "active" | "retired" | "revoked";
  version?: number;
}

/**
 * Verify a canonical Ed25519 signature against the workspace's key history.
 * With a fingerprint the named version is used (and a revoked or unknown one
 * fails closed); without one the active key is tried first, then every
 * retired key, so an old receipt keeps verifying after a rotation.
 */
export function verifyWithWorkspaceKeys(
  repo: Repository,
  workspaceId: string,
  payload: unknown,
  signature: string,
  signerFingerprint?: string | null,
): WorkspaceSignatureVerification {
  if (signerFingerprint) {
    const version = repo.workspaceKeyVersionByFingerprint(workspaceId, signerFingerprint);
    if (!version) return { valid: false, reason: "unknown_signer_key" };
    if (version.status === "revoked") {
      return {
        valid: false,
        reason: "signer_key_revoked",
        keyFingerprint: version.keyFingerprint,
        status: version.status,
        version: version.version,
      };
    }
    const ok = verifyCanonical(payload, signature, version.publicKeyPem);
    return ok
      ? { valid: true, keyFingerprint: version.keyFingerprint, status: version.status, version: version.version }
      : {
          valid: false,
          reason: "signature_invalid",
          keyFingerprint: version.keyFingerprint,
          status: version.status,
          version: version.version,
        };
  }
  const versions = repo.listWorkspaceKeyVersions(workspaceId);
  const ordered = [
    ...versions.filter((version) => version.status === "active"),
    ...versions.filter((version) => version.status === "retired"),
  ];
  for (const version of ordered) {
    if (verifyCanonical(payload, signature, version.publicKeyPem)) {
      return { valid: true, keyFingerprint: version.keyFingerprint, status: version.status, version: version.version };
    }
  }
  return { valid: false, reason: "signature_invalid" };
}
