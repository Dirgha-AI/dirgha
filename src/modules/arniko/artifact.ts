/**
 * Staged, digest-pinned artifact metadata for the arniko module.
 *
 * Follows the stack artifact signing pattern from L1
 * (`signStackArtifact` / `verifyStackArtifacts` in `src/stack/artifacts.ts`):
 * the artifact is a deterministic byte string, its identity is the
 * `sha256:<hex>` digest of those exact bytes, and signing produces an
 * Ed25519 signature plus the signer reference.
 *
 * Lane L4 stages the metadata only. No release private key ships in this
 * repo and nothing here is published: the arniko publish remains
 * founder-gated until an independent verifier signs off, at which point
 * `stageArnikoArtifactSigning` is run with the release key and the
 * resulting `{digest, signatureRef, signature}` triple is what a stack
 * lock pins. Until then `ARNIKO_STAGED_ARTIFACT.signature` is null and
 * any consumer can (and should) treat the module as not yet publishable.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { canonicalizeJcs, sha256Hex } from "../../safety/lokahi-crypto.js";
import { signStackArtifact, type ArtifactKey } from "../../stack/artifacts.js";
import {
  ARNIKO_MODULE_VERSION,
  ARNIKO_SCAN_PROFILES,
} from "./scan-profile.js";

/** Signer reference recorded before a release key is assigned. */
export const ARNIKO_STAGED_SIGNATURE_REF = "arniko-release-unassigned" as const;

export interface ArnikoStagedArtifact {
  readonly digest: string;
  readonly signatureRef: string;
  /** Null until a release key signs the staged bytes at publish time. */
  readonly signature: string | null;
  readonly staged: true;
  readonly bytesLength: number;
}

/**
 * The exact artifact bytes: a canonical-JSON manifest of the module's
 * identity and its single scan-profile definition. Any change to the
 * module version or profile contents changes these bytes and therefore
 * the pinned digest — that is the point of pinning.
 */
export function buildArnikoArtifactBytes(): Buffer {
  const manifest = {
    name: "arniko",
    version: ARNIKO_MODULE_VERSION,
    apiVersion: 1,
    capabilities: ["scan.execute", "evidence.findings"],
    // Literal copy of ARNIKO_FINDINGS_SCHEMA from ./index.js (kept literal
    // to avoid a module cycle: index.ts imports this file for the staged
    // digest defaults). A test pins the two equal.
    evidenceSchemas: ["arniko.findings/2"],
    licenses: ["Apache-2.0 OR MPL-2.0"],
    scanProfiles: {
      local: {
        transport: ARNIKO_SCAN_PROFILES.local.transport,
        scanners: [...ARNIKO_SCAN_PROFILES.local.scanners],
      },
      service: {
        transport: ARNIKO_SCAN_PROFILES.service.transport,
        tools: [...ARNIKO_SCAN_PROFILES.service.tools],
      },
    },
  };
  return Buffer.from(canonicalizeJcs(manifest), "utf8");
}

/** Digest (stack form `sha256:<hex>`) of the staged artifact bytes. */
export function arnikoArtifactDigest(bytes: Uint8Array): string {
  return `sha256:${sha256Hex(bytes)}`;
}

/** The staged artifact metadata pinned in this repo. Publish NOTHING from this alone. */
export const ARNIKO_STAGED_ARTIFACT: ArnikoStagedArtifact = Object.freeze({
  digest: arnikoArtifactDigest(buildArnikoArtifactBytes()),
  signatureRef: ARNIKO_STAGED_SIGNATURE_REF,
  signature: null,
  staged: true,
  bytesLength: buildArnikoArtifactBytes().length,
});

/**
 * Sign the staged bytes with a release Ed25519 key, following the L1 stack
 * pattern. The returned triple is lock-ready metadata; it does not publish
 * anything. Caller supplies the key — no key material lives in this repo.
 */
export function stageArnikoArtifactSigning(opts: {
  readonly privateKey: ArtifactKey;
  readonly keyId: string;
}): { readonly digest: string; readonly signatureRef: string; readonly signature: string } {
  return signStackArtifact(buildArnikoArtifactBytes(), opts.privateKey, opts.keyId);
}
