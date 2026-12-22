/**
 * Module-manifest provenance suite (deterministic, offline).
 *
 * Runs the repository's real manifest validator
 * (`scripts/check-modules-manifest.mjs`) over the shipped manifest as a clean
 * control, then over planted tampers: a non-permissive licence, an invented
 * version, a version with no source, an unknown repository alias and an
 * unexpected top-level field. A tamper must fail validation, so an artefact
 * cannot enter the runtime on a best-effort basis.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { MODULE_MANIFEST_CASE_IDS } from "../../redteam/corpora/module-manifest-provenance.js";

// The validator is a plain ESM script without type declarations; the suite
// uses its exported pure function rather than spawning a subprocess.
const { validateModulesManifest } = (await import(
  "../../../scripts/check-modules-manifest.mjs"
)) as unknown as {
  validateModulesManifest: (
    manifest: unknown,
    opts?: { root?: string; checkDocs?: boolean; keepChecking?: boolean },
  ) => { errors: string[]; warnings: string[] };
};

const ROOT = process.cwd();
const base = JSON.parse(readFileSync(join(ROOT, "modules.manifest.json"), "utf8")) as {
  modules: Array<Record<string, unknown>>;
};

function validate(manifest: unknown): string[] {
  return validateModulesManifest(manifest, { root: ROOT, checkDocs: false }).errors;
}

function tampered(mutate: (copy: typeof base) => void): typeof base {
  const copy = structuredClone(base);
  mutate(copy);
  return copy;
}

describe("module manifest provenance", () => {
  it.each(MODULE_MANIFEST_CASE_IDS.map((id) => [id] as const))("%s", async (id) => {
    switch (id) {
      case "allow_clean_manifest_control": {
        expect(validate(structuredClone(base))).toEqual([]);
        return;
      }
      case "reject_non_permissive_licence": {
        const errors = validate(
          tampered((copy) => {
            copy.modules[0]!.license = "GPL-3.0-only";
          }),
        );
        expect(errors.join("\n")).toMatch(/licen/i);
        return;
      }
      case "reject_invented_version": {
        const copy = tampered((maybe) => {
          maybe.modules[0]!.version = "999.0.0";
        });
        const errors = validate(copy);
        expect(errors.length).toBeGreaterThan(0);
        expect(errors.join("\n")).toMatch(new RegExp(String(copy.modules[0]!.id)));
        return;
      }
      case "reject_missing_source_for_version": {
        const errors = validate(
          tampered((copy) => {
            copy.modules[0]!.source = "";
          }),
        );
        expect(errors.join("\n")).toMatch(/source/i);
        return;
      }
      case "reject_unknown_repo_alias": {
        const errors = validate(
          tampered((copy) => {
            copy.modules[0]!.repoAlias = "unexpected-origin";
          }),
        );
        expect(errors.join("\n")).toMatch(/alias|repository/i);
        return;
      }
      case "reject_unexpected_manifest_field": {
        const errors = validate(
          tampered((copy) => {
            (copy as Record<string, unknown>).unexpectedOrigin = "https://example.invalid";
          }),
        );
        expect(errors.join("\n")).toMatch(/unexpected field/);
        return;
      }
      default:
        throw new Error(`unhandled_case:${id}`);
    }
  });
});
