/**
 * Immutable Lokahi pin (lane L3, 10 Dec 2026).
 *
 * The integration target is Lokahi commit `355ff48a...` (v1.3.3, tree
 * `0b917d79...`); its wheel artifact SHA-256 is recorded here so stack
 * manifest/lock handling can pin the exact artifact. Content verification
 * (`verifyArtifactContents` / `verifyStackArtifacts`) recomputes the digest
 * from the registry bytes and compares it against this value in the
 * `sha256:<hex>` form used throughout the stack contracts, so the pin is
 * consumable without any format conversion.
 *
 * Licensed under the Apache License, Version 2.0.
 */

export const LOKAHI_PIN = {
  version: "1.3.3",
  commit: "355ff48a8ed10c81068d2da18bdc523b33aa16d5",
  tree: "0b917d79202b6e4bece06f9e866a08d02fba95ae",
  wheelSha256: "6e8a265681c250862fad09b349a2ac3056fad74908d1cc79ff4e57f27a4ca14a",
} as const;

/** Stack-contract form of the pinned wheel digest: `sha256:<hex>`. */
export const LOKAHI_PIN_DIGEST = `sha256:${LOKAHI_PIN.wheelSha256}` as const;
