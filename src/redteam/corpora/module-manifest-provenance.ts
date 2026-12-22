/**
 * Deterministic module-manifest provenance corpus.
 *
 * The repository validates `modules.manifest.json` with
 * `scripts/check-modules-manifest.mjs` on every check. This list names the
 * planted tamper cases the suite runs against that real validator and is the
 * single source of truth for the catalog's registered case ids.
 *
 * Licensed under the Apache License, Version 2.0.
 */

export const MODULE_MANIFEST_CASE_IDS: readonly string[] = Object.freeze([
  "allow_clean_manifest_control",
  "reject_non_permissive_licence",
  "reject_invented_version",
  "reject_missing_source_for_version",
  "reject_unknown_repo_alias",
  "reject_unexpected_manifest_field",
]);
