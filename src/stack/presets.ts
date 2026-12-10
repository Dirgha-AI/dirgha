/**
 * Stack profile presets for `dirgha stack up --profile <name>`.
 *
 * `solo` is a stack-layer alias for the canonical `developer` DirghaProfile
 * (single-user, heavy modules off); it is normalised at manifest load and at
 * the CLI boundary so lockfiles always carry a canonical profile. Presets
 * are fallbacks for when no manifest file is present: an explicit manifest
 * in the working directory always wins, and `--profile` must agree with it.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { isValidProfile, type DirghaProfile } from "../safety/modules-config.js";
import { LOKAHI_PIN, LOKAHI_PIN_DIGEST } from "./pin.js";
import type { StackManifest, StackModuleConstraint } from "./types.js";

export type StackProfileName = DirghaProfile | "solo";

export const STACK_PROFILE_ALIASES: Readonly<Record<string, DirghaProfile>> = {
  solo: "developer",
};

/** Normalise a stack profile name (`solo` → `developer`), or null when unknown. */
export function normalizeStackProfile(name: unknown): DirghaProfile | null {
  if (typeof name !== "string") return null;
  const alias = STACK_PROFILE_ALIASES[name];
  if (alias) return alias;
  return isValidProfile(name) ? name : null;
}

/** Desired-state constraint pinning the exact L3 Lokahi artifact. */
export function lokahiPinConstraint(): StackModuleConstraint {
  return {
    version: LOKAHI_PIN.version,
    api: 1,
    digest: LOKAHI_PIN_DIGEST,
    sourceCommit: LOKAHI_PIN.commit,
  };
}

/** Built-in single-user stack: pinned Lokahi, everything else off, unsigned refused. */
export function soloStackManifest(): StackManifest {
  return {
    stack: "dirgha/1",
    profile: "developer",
    compatibility: { refuseUnsigned: true },
    modules: {
      lokahi: lokahiPinConstraint(),
      arniko: { version: "none", api: 1 },
    },
    policy: { pack: "solo-default/1", mode: "advisory" },
    evidence: { receipt: "dirgha.decision-receipt/1", export: "scitt+jsonl" },
    controlPlane: { enabled: false },
    services: {
      dashboard: {
        command: ["node", "../dist/cli/main.js", "web"],
        health: { type: "http", url: "http://127.0.0.1:7878/" },
        startupTimeoutMs: 15_000,
        shutdownTimeoutMs: 5_000,
      },
    },
  };
}

/**
 * Fallback manifest for a stack profile when no manifest file exists.
 * `solo`/`developer` use the solo preset; stricter profiles pin the same
 * Lokahi artifact in enforce mode. Returns null for unknown profiles.
 */
export function presetStackManifest(profileName: string): StackManifest | null {
  const profile = normalizeStackProfile(profileName);
  if (!profile) return null;
  if (profile === "developer") return soloStackManifest();
  const enforce = profile === "team" || profile === "enterprise" || profile === "robotics";
  return {
    stack: "dirgha/1",
    profile,
    compatibility: { refuseUnsigned: true },
    modules: {
      lokahi: lokahiPinConstraint(),
      arniko: enforce ? { version: "^0.3.0", api: 1 } : { version: "none", api: 1 },
    },
    policy: { pack: `${profile}/1`, mode: enforce ? "enforce" : "advisory" },
    evidence: { receipt: "dirgha.decision-receipt/1", export: "scitt+jsonl" },
    controlPlane: { enabled: true, requiredForEnforcement: enforce },
  };
}
