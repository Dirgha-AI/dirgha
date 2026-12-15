/**
 * Dirgha-native stack contracts.
 *
 * The stack manifest is desired state. The lockfile is the exact, verified
 * resolution of that state against available module manifests.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import type { ModuleArtifact, ModuleHealth } from "../modules/contracts.js";
import type { DirghaProfile } from "../safety/modules-config.js";

export const STACK_CONTRACT = "dirgha/1" as const;
export const STACK_LOCK_SCHEMA = "dirgha.stack-lock/1" as const;

export type StackPolicyMode = "off" | "advisory" | "enforce";

export interface StackPolicy {
  readonly pack: string;
  readonly mode?: StackPolicyMode;
  readonly digest?: string;
  /** ISO timestamp after which this policy bundle is stale and must be refused. */
  readonly expiresAt?: string;
  readonly [key: string]: unknown;
}

/**
 * Signature enforcement for the stack. When `refuseUnsigned` is true, an
 * active module without an Ed25519 artifact signature — or a lock without a
 * lock signature where one is required — is refused by name
 * (`REFUSE_UNSIGNED: ...`), never silently accepted.
 */
export interface StackCompatibility {
  readonly refuseUnsigned?: boolean;
  readonly [key: string]: unknown;
}

export interface StackEvidence {
  readonly receipt: string;
  readonly export?: string;
  readonly [key: string]: unknown;
}

export interface StackControlPlane {
  readonly enabled: boolean;
  readonly requiredForEnforcement?: boolean;
  readonly [key: string]: unknown;
}

export type StackServiceHealth =
  | { readonly type: "http"; readonly url: string }
  | { readonly type: "tcp"; readonly host: string; readonly port: number };

export interface StackService {
  readonly command: readonly string[];
  readonly cwd?: string;
  readonly env?: Readonly<Record<string, string>>;
  readonly health?: StackServiceHealth;
  readonly startupTimeoutMs?: number;
  readonly shutdownTimeoutMs?: number;
}

export interface StackModuleConstraint {
  /**
   * Exact product version, a semver range (e.g. `^1.3.3`, `~1.4.0`,
   * `>=1.0.0 <2.0.0`), or "none" for an explicitly disabled module.
   * Ranges resolve to the highest satisfying available version and the lock
   * records that exact version.
   */
  readonly version: string;
  /** Exact module API major. */
  readonly api: number;
  /** Optional expected signer identity for desired-state pinning. */
  readonly signatureRef?: string;
  /** Optional expected artifact digest for desired-state pinning. */
  readonly digest?: string;
  /** Optional required capabilities. */
  readonly capabilities?: readonly string[];
  /** Optional exact source commit. */
  readonly sourceCommit?: string;
  readonly [key: string]: unknown;
}

export interface StackManifest {
  readonly stack: typeof STACK_CONTRACT;
  readonly profile: DirghaProfile;
  readonly modules: Readonly<Record<string, StackModuleConstraint>>;
  readonly policy: StackPolicy;
  readonly evidence: StackEvidence;
  readonly controlPlane: StackControlPlane;
  readonly compatibility?: StackCompatibility;
  readonly services?: Readonly<Record<string, StackService>>;
}

export interface StackModuleSource {
  readonly repository?: string;
  readonly commit?: string;
  readonly [key: string]: unknown;
}

/**
 * Structural subset of the module-host manifest needed by the stack resolver.
 * Full ModuleManifest values are assignable to this shape; the resolver does
 * not require runtime-only fields before a module is loaded.
 */
export interface StackModuleManifest {
  readonly name: string;
  readonly version: string;
  readonly apiVersion: number;
  readonly artifact: ModuleArtifact;
  readonly source?: StackModuleSource;
  readonly sourceCommit?: string;
  readonly capabilities?: readonly string[];
  readonly platforms?: readonly string[];
  readonly health?: ModuleHealth;
  readonly [key: string]: unknown;
}

export interface ResolvedStackModule {
  readonly name: string;
  /** Exact resolved version (the lock pin), even when the manifest used a range. */
  readonly version: string;
  readonly apiVersion: number;
  readonly artifact: ModuleArtifact | null;
  readonly source?: StackModuleSource;
  /** The manifest range this was resolved from, when it was not an exact version. */
  readonly requestedVersion?: string;
}

export interface ModuleCompatibility {
  readonly name: string;
  readonly compatible: boolean;
  readonly checks: {
    readonly api: boolean;
    readonly version: boolean;
    readonly digest: boolean;
    readonly signer: boolean;
  };
  readonly errors: readonly string[];
}

export interface StackResolution {
  readonly ok: boolean;
  readonly resolved: readonly ResolvedStackModule[];
  readonly compatibility: readonly ModuleCompatibility[];
  readonly errors: readonly string[];
}

export interface StackLockfile {
  readonly schema: typeof STACK_LOCK_SCHEMA;
  readonly stack: typeof STACK_CONTRACT;
  readonly profile: DirghaProfile;
  readonly createdAt: string;
  readonly modules: readonly ResolvedStackModule[];
  readonly policy?: StackPolicy;
  readonly evidence?: StackEvidence;
  readonly controlPlane?: StackControlPlane;
  readonly compatibility?: StackCompatibility;
  readonly services?: Readonly<Record<string, StackService>>;
  readonly signature?: StackLockSignature;
}

/**
 * A lockfile's own signature. The `signature` member is excluded from the
 * signed bytes, so it covers the whole lock body including every module.
 */
export interface StackLockSignature {
  readonly alg: "Ed25519";
  readonly kid: string;
  readonly domain: string;
  readonly value: string;
}

export interface StackLockVerificationOptions {
  /** Pinned public key, PEM. Enables cryptographic verification of the lock. */
  readonly publicKeyPem?: string;
  /** Refuse an unsigned lock. A stack with `compatibility.refuseUnsigned` must set this. */
  readonly requireSignature?: boolean;
}

export interface StackLockVerification {
  readonly ok: boolean;
  readonly verified: readonly ResolvedStackModule[];
  readonly errors: readonly string[];
}

export type StackHealthStatus = "healthy" | "unhealthy" | "unknown" | "disabled";

export interface StackModuleHealth {
  readonly name: string;
  readonly status: StackHealthStatus;
  readonly message?: string;
  readonly details?: Readonly<Record<string, unknown>>;
}

export interface StackDoctorReport {
  readonly ok: boolean;
  readonly stack: typeof STACK_CONTRACT;
  readonly profile: DirghaProfile;
  readonly lifecycle: "not-started";
  readonly compatibility: readonly ModuleCompatibility[];
  readonly health: readonly StackModuleHealth[];
  readonly errors: readonly string[];
  readonly warnings: readonly string[];
  readonly policy?: StackPolicy;
  readonly evidence?: StackEvidence;
  readonly controlPlane?: StackControlPlane;
}

export interface CreateLockfileOptions {
  readonly createdAt?: string;
}

export type StackDoctorCheckStatus = "pass" | "fail" | "warn";

export interface StackDoctorCheck {
  readonly name: string;
  readonly status: StackDoctorCheckStatus;
  readonly detail: string;
}

/** Strict stack doctor report: every named check that gates `stack up`. */
export interface StackStrictDoctorReport {
  readonly ok: boolean;
  readonly strict: true;
  readonly stack: typeof STACK_CONTRACT;
  readonly profile: DirghaProfile;
  readonly lifecycle: "not-started";
  readonly checks: readonly StackDoctorCheck[];
  readonly compatibility: readonly ModuleCompatibility[];
  readonly health: readonly StackModuleHealth[];
  readonly errors: readonly string[];
  readonly warnings: readonly string[];
  readonly policy?: StackPolicy;
  readonly evidence?: StackEvidence;
  readonly controlPlane?: StackControlPlane;
}
