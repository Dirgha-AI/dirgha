/**
 * Offline Ed25519 trust store with key rotation and revocation.
 *
 * A store lists named SPKI public keys with lifecycle state. `active` and
 * `retired` keys verify existing signatures; `retired` means "do not sign new
 * artifacts". `revoked` keys are always refused. Optional validity windows are
 * enforced against the caller-supplied verification time.
 *
 * Licensed under the Apache License, Version 2.0.
 */
import type { KeyObject } from "node:crypto";
export declare const TRUST_STORE_SCHEMA: "dirgha.lab.trust-store/1";
export declare const TRUST_KEY_STATUSES: readonly ["active", "retired", "revoked"];
export type TrustKeyStatus = (typeof TRUST_KEY_STATUSES)[number];
export interface TrustStoreKey {
    readonly key_id: string;
    readonly public_key: string;
    readonly status?: TrustKeyStatus;
    readonly valid_from?: string;
    readonly valid_until?: string;
    readonly revoked_at?: string;
    readonly note?: string;
}
export interface LabTrustStore {
    readonly schema: typeof TRUST_STORE_SCHEMA;
    readonly keys: readonly TrustStoreKey[];
}
export interface TrustedKey {
    readonly key_id: string;
    readonly key: KeyObject;
    readonly status: TrustKeyStatus;
}
export interface TrustStoreResolution {
    readonly keys: readonly TrustedKey[];
    readonly errors: readonly string[];
}
/** Validate trust store structure, key ids, statuses and Ed25519 public keys. */
export declare function validateTrustStore(raw: unknown): string[];
/**
 * Resolve usable Ed25519 keys for verification. When `keyId` is supplied the
 * named key must exist, be usable and be inside its validity window. Without
 * `keyId`, all non-revoked in-window keys are returned so a rotated store can
 * verify artifacts signed by either an active or retired key.
 */
export declare function resolveTrustedEd25519Keys(store: unknown, options?: {
    readonly keyId?: string;
    readonly now?: Date | string;
}): TrustStoreResolution;
