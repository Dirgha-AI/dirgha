/**
 * Signed offline policy bundles (gap G9, threat T7).
 *
 * Offline behaviour is defined, not improvised: when the policy server is
 * unreachable (partition), the stack may act only under a signed bundle
 * that is unexpired and unrevoked at act time. Anything else refuses.
 * A partition alone never grants authority — silence from the server is
 * not consent, and a missing/invalid bundle is a refusal, never a silent
 * allow.
 *
 * Bundle format (`dirgha.offline-policy.v1`): an issuer id, a bundle id and
 * policy version, `issuedAt`/`expiresAt`, the policy payload (opaque JSON,
 * carried verbatim), and a revocation list naming predecessor bundle ids /
 * policy versions this bundle supersedes as revoked. Signing and
 * verification reuse the existing RFC-8785 JCS + Ed25519 envelope
 * (`signManifestEd25519` / `verifyManifestEd25519` from lokahi-crypto.ts,
 * including its fail-closed `alg` dispatch) — no new signature scheme.
 *
 * Revocation has two sources, both checked at verify/act time:
 *  1. the caller's external revocation list (authoritative, supplied by
 *     whoever holds the current list), and
 *  2. the bundle's own embedded `revocations` (a bundle naming its own id
 *     or policy version as revoked is refused).
 * Entries match on bundle id or policy version. A revocation list that
 * cannot be obtained is NOT treated as empty when the caller requires one:
 * pass `requireRevocationList: true` and a missing list refuses
 * (`revocation_list_unavailable`) instead of silently allowing.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import {
  signManifestEd25519,
  verifyManifestEd25519,
} from "./lokahi-crypto.js";

/** Clock skew tolerated for future-dated bundles (matches the S2 verifier). */
export const OFFLINE_POLICY_CLOCK_SKEW_MS = 5_000;

export interface OfflinePolicyBundle {
  bundleVersion: "dirgha.offline-policy.v1";
  /** Issuer identity (e.g. an organisation policy authority id). */
  issuer: string;
  /** Unique bundle id; revocation lists name bundles by this id. */
  bundleId: string;
  /** Policy version carried by this bundle; revocation lists may name it too. */
  policyVersion: string;
  issuedAt: string;
  expiresAt: string;
  /** Opaque policy payload, carried verbatim inside the signed bytes. */
  policy: Record<string, unknown>;
  /** Predecessor bundle ids / policy versions revoked by this bundle. */
  revocations: string[];
  signature_algorithm?: "RFC8785-Ed25519";
  alg?: "ed25519";
  signer_key_fingerprint?: string;
  signature?: string;
}

export interface OfflinePolicyVerifyOptions {
  /** Trusted issuer public keys (PEM). At least one must verify the signature. */
  trustedIssuerPublicKeysPem: string[];
  now?: Date;
  /** When set, the bundle issuer must equal this exactly. */
  expectedIssuer?: string;
  /** External revocation entries (bundle ids or policy versions). */
  revocationList?: readonly string[];
  /**
   * When true, a missing revocation list refuses instead of being treated
   * as empty. Use for deployments whose policy requires a known-current
   * revocation state before acting offline.
   */
  requireRevocationList?: boolean;
}

export interface OfflinePolicyVerifyResult {
  usable: boolean;
  reason: string;
  bundleId?: string;
  policyVersion?: string;
  issuer?: string;
}

/**
 * Create and sign an offline policy bundle. Throws on a configuration that
 * could never verify (empty issuer/id/version, non-positive TTL, expiry not
 * after issue) so a broken bundle is caught at issuance, not at act time.
 */
export function createOfflinePolicyBundle(opts: {
  issuer: string;
  bundleId: string;
  policyVersion: string;
  policy: Record<string, unknown>;
  issuerPrivateKeyPem: string;
  revocations?: readonly string[];
  /** Lifetime in seconds from `now`; ignored when `expiresAt` is given. */
  ttlSeconds?: number;
  issuedAt?: Date;
  expiresAt?: Date;
}): OfflinePolicyBundle {
  if (!opts.issuer?.trim()) throw new Error("offline policy bundle requires an issuer");
  if (!opts.bundleId?.trim()) throw new Error("offline policy bundle requires a bundleId");
  if (!opts.policyVersion?.trim()) {
    throw new Error("offline policy bundle requires a policyVersion");
  }
  if (!opts.policy || typeof opts.policy !== "object" || Array.isArray(opts.policy)) {
    throw new Error("offline policy bundle requires an object policy payload");
  }
  const issuedAt = opts.issuedAt ?? new Date();
  let expiresAt = opts.expiresAt;
  if (!expiresAt) {
    const ttl = opts.ttlSeconds ?? 86_400;
    if (!Number.isFinite(ttl) || ttl <= 0) {
      throw new Error("offline policy bundle ttlSeconds must be positive");
    }
    expiresAt = new Date(issuedAt.getTime() + ttl * 1000);
  }
  if (!(expiresAt.getTime() > issuedAt.getTime())) {
    throw new Error("offline policy bundle expiresAt must be after issuedAt");
  }
  const revocations = [...new Set(opts.revocations ?? [])].sort();
  const unsigned: Record<string, unknown> = {
    bundleVersion: "dirgha.offline-policy.v1",
    issuer: opts.issuer,
    bundleId: opts.bundleId,
    policyVersion: opts.policyVersion,
    issuedAt: issuedAt.toISOString(),
    expiresAt: expiresAt.toISOString(),
    policy: opts.policy,
    revocations,
  };
  const { signedManifest } = signManifestEd25519(unsigned, opts.issuerPrivateKeyPem);
  return signedManifest as unknown as OfflinePolicyBundle;
}

function isRevoked(bundle: OfflinePolicyBundle, external: readonly string[]): boolean {
  const ids = [bundle.bundleId, bundle.policyVersion];
  const embedded = Array.isArray(bundle.revocations) ? bundle.revocations : [];
  return [...embedded, ...external].some((entry) => ids.includes(entry));
}

/**
 * Verify a bundle at act time: schema, signature against a trusted issuer
 * key, validity window, and revocation. Fail-closed on every defect.
 */
export function verifyOfflinePolicyBundle(
  bundle: OfflinePolicyBundle | null | undefined,
  opts: OfflinePolicyVerifyOptions,
): OfflinePolicyVerifyResult {
  const fail = (reason: string): OfflinePolicyVerifyResult => ({
    usable: false,
    reason,
    bundleId: bundle?.bundleId,
    policyVersion: bundle?.policyVersion,
    issuer: bundle?.issuer,
  });

  if (!bundle || typeof bundle !== "object") return fail("offline_policy_missing");
  if (bundle.bundleVersion !== "dirgha.offline-policy.v1") {
    return fail("offline_policy_unsupported_version");
  }
  if (!bundle.issuer?.trim() || !bundle.bundleId?.trim() || !bundle.policyVersion?.trim()) {
    return fail("offline_policy_malformed");
  }
  if (!bundle.policy || typeof bundle.policy !== "object" || Array.isArray(bundle.policy)) {
    return fail("offline_policy_malformed");
  }
  if (opts.expectedIssuer !== undefined && bundle.issuer !== opts.expectedIssuer) {
    return fail("offline_policy_issuer_mismatch");
  }
  if (!opts.trustedIssuerPublicKeysPem || opts.trustedIssuerPublicKeysPem.length === 0) {
    return fail("no_trusted_issuer_configured");
  }
  if (opts.requireRevocationList && opts.revocationList === undefined) {
    return fail("revocation_list_unavailable");
  }

  const now = opts.now ?? new Date();
  const issuedMs = Date.parse(bundle.issuedAt);
  const expiresMs = Date.parse(bundle.expiresAt);
  if (!Number.isFinite(issuedMs) || !Number.isFinite(expiresMs) || expiresMs <= issuedMs) {
    return fail("offline_policy_malformed_validity_window");
  }
  if (issuedMs > now.getTime() + OFFLINE_POLICY_CLOCK_SKEW_MS) {
    return fail("offline_policy_not_yet_valid");
  }
  if (expiresMs <= now.getTime()) {
    return fail("offline_policy_expired");
  }

  if (isRevoked(bundle, opts.revocationList ?? [])) {
    return fail("offline_policy_revoked");
  }

  // Signature last among cheap checks, but still mandatory: try each
  // trusted issuer key; the bundle's signed signer fingerprint (when
  // present) must match the key that verifies (enforced inside
  // verifyManifestEd25519).
  let lastReason = "offline_policy_signature_untrusted";
  for (const pem of opts.trustedIssuerPublicKeysPem) {
    const res = verifyManifestEd25519(
      bundle as unknown as Record<string, unknown>,
      pem,
    );
    if (res.valid) {
      return {
        usable: true,
        reason: "offline_policy_valid",
        bundleId: bundle.bundleId,
        policyVersion: bundle.policyVersion,
        issuer: bundle.issuer,
      };
    }
    lastReason = `offline_policy_signature_invalid:${res.reason ?? "verification_failed"}`;
  }
  return fail(lastReason);
}

export interface OfflineActInput {
  bundle: OfflinePolicyBundle | null | undefined;
  verify: OfflinePolicyVerifyOptions;
  /** True when the policy server is unreachable (network partition). */
  partitioned: boolean;
}

export interface OfflineActResult {
  allowed: boolean;
  reason: string;
}

/**
 * The act-time gate. This is the function a caller consults before acting
 * while (or regardless of whether) the server is reachable:
 *
 *  - partitioned + valid signed bundle  -> allowed under that bundle only;
 *  - partitioned + missing/expired/revoked/invalid bundle -> refused with
 *    `offline_partition_refused:<underlying reason>` — the partition never
 *    silently allows;
 *  - not partitioned -> same bundle verification decides (online refresh
 *    is a transport concern of the caller; the bundle is still the
 *    authority presented here).
 */
export function evaluateOfflineAct(input: OfflineActInput): OfflineActResult {
  const res = verifyOfflinePolicyBundle(input.bundle, input.verify);
  if (res.usable) {
    return { allowed: true, reason: res.reason };
  }
  return input.partitioned
    ? { allowed: false, reason: `offline_partition_refused:${res.reason}` }
    : { allowed: false, reason: res.reason };
}
