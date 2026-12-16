/**
 * Schema classification for Dirgha Lab JSON artifacts.
 *
 * Every artifact the console recognizes carries a top-level `schema` string
 * from the frozen Lab contracts. The table below is the complete allow-list:
 * anything else is left out of the inventory rather than guessed at.
 *
 * Licensed under the Apache License, Version 2.0.
 */
export declare const ARTIFACT_CATEGORIES: readonly ["workcell", "protocol", "campaign-bundle", "driver-conformance", "driver-certification", "fleet-registry", "fleet-health", "fleet-update-state", "protocol-pack"];
export type ArtifactCategory = (typeof ARTIFACT_CATEGORIES)[number];
/**
 * Schema string to console category. The non-contract entries mirror the
 * constants owned by the producing packages (lab-conformance, lab-fleet,
 * lab-packs); they are inlined here so the console does not have to load a
 * conformance harness or fleet runtime just to label a file.
 */
export declare const SCHEMA_CATEGORIES: Readonly<Record<string, ArtifactCategory>>;
/** Return the console category for a schema id, or null when unrecognized. */
export declare function classifySchema(schema: unknown): ArtifactCategory | null;
