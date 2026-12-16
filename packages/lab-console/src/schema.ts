/**
 * Schema classification for Dirgha Lab JSON artifacts.
 *
 * Every artifact the console recognizes carries a top-level `schema` string
 * from the frozen Lab contracts. The table below is the complete allow-list:
 * anything else is left out of the inventory rather than guessed at.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import {
  CAMPAIGN_BUNDLE_SCHEMA,
  LAB_PROTOCOL_SCHEMA,
  WORKCELL_SCHEMA,
} from "../../lab-contracts/src/index.js";

export const ARTIFACT_CATEGORIES = [
  "workcell",
  "protocol",
  "campaign-bundle",
  "driver-conformance",
  "driver-certification",
  "fleet-registry",
  "fleet-health",
  "fleet-update-state",
  "protocol-pack",
] as const;

export type ArtifactCategory = (typeof ARTIFACT_CATEGORIES)[number];

/**
 * Schema string to console category. The non-contract entries mirror the
 * constants owned by the producing packages (lab-conformance, lab-fleet,
 * lab-packs); they are inlined here so the console does not have to load a
 * conformance harness or fleet runtime just to label a file.
 */
export const SCHEMA_CATEGORIES: Readonly<Record<string, ArtifactCategory>> = Object.freeze({
  [WORKCELL_SCHEMA]: "workcell",
  [LAB_PROTOCOL_SCHEMA]: "protocol",
  [CAMPAIGN_BUNDLE_SCHEMA]: "campaign-bundle",
  "dirgha.lab.driver-conformance/1": "driver-conformance",
  "dirgha.lab.driver-certification/1": "driver-certification",
  "dirgha.lab.fleet-registry/1": "fleet-registry",
  "dirgha.lab.fleet-health/1": "fleet-health",
  "dirgha.lab.fleet-update-state/1": "fleet-update-state",
  "dirgha.lab.protocol-pack/1": "protocol-pack",
});

/** Return the console category for a schema id, or null when unrecognized. */
export function classifySchema(schema: unknown): ArtifactCategory | null {
  if (typeof schema !== "string") return null;
  return Object.prototype.hasOwnProperty.call(SCHEMA_CATEGORIES, schema)
    ? SCHEMA_CATEGORIES[schema] ?? null
    : null;
}
