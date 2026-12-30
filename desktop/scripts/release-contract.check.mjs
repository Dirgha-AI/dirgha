// Release-workflow argument contract check (runnable without npm install).
// Run: node --test desktop/scripts/release-contract.check.mjs
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const workflow = readFileSync(
  resolve(repoRoot, ".github", "workflows", "desktop-release.yml"),
  "utf8",
);

function indexOf(fragment) {
  const index = workflow.indexOf(fragment);
  assert.ok(index !== -1, `workflow must contain: ${fragment}`);
  return index;
}

function indexOfAfter(fragment, afterIndex) {
  const index = workflow.indexOf(fragment, afterIndex);
  assert.ok(index !== -1, `workflow must contain after position ${afterIndex}: ${fragment}`);
  return index;
}

describe("desktop-release.yml contract", () => {
  it("requires an explicit unsigned opt-in input", () => {
    indexOf("allow_unsigned_draft:");
    indexOf('type: boolean');
  });

  it("wires the environment validator with the matrix platform", () => {
    const validateStep = indexOf("Validate release environment (fail closed without credentials)");
    const validate = indexOfAfter("scripts/validate-release-environment.py", validateStep);
    const platform = indexOfAfter("--platform", validateStep);
    const matrixPlatform = indexOf("${{ matrix.validator_platform }}");
    const tauri = indexOf("tauri-apps/tauri-action");
    assert.ok(validateStep < validate, "validator must be in the validate step");
    assert.ok(validate < tauri, "validator must run before the installer build");
    assert.ok(platform < tauri && matrixPlatform < tauri);
    indexOf("steps.mode.outputs.require_signing");
  });

  it("wires the bundle verifier after the installer build", () => {
    const verifyStep = indexOf("Verify release bundles");
    const verify = indexOfAfter("scripts/verify-release-bundle.py", verifyStep);
    const tauri = indexOf("tauri-apps/tauri-action");
    assert.ok(verifyStep < verify, "verifier must be in the verify step");
    assert.ok(verify > tauri, "verifier must run after the installer build");
    indexOf("--bundle");
    indexOf("--bundle-root");
    indexOf("${{ matrix.verify_bundles }}");
    indexOf("--skip-sidecar");
    indexOf('"$REQUIRE_SIDECAR" != "true"');
    indexOf("--signed");
    indexOf("--notarized");
    assert.ok(!workflow.includes('verify_bundles: "appimage deb"'));
  });

  it("forces production mode for tags", () => {
    indexOf('"$REF_TYPE" = "tag"');
    indexOf("production-signed");
    indexOf("unsigned-draft");
    indexOf('TAG_INPUT: ${{ inputs.tag }}');
    indexOf('[ -n "$TAG_INPUT" ]');
  });

  it("wires the unsigned preview release with a signed updater manifest", () => {
    indexOf("desktop-preview-v*");
    indexOf("unsigned-preview");
    indexOf("--preview");
    indexOf("TAURI_SIGNING_PRIVATE_KEY_PASSWORD");
    indexOf("attest-build-provenance");
  });

  it("keeps releases as drafts and documents manual promotion", () => {
    indexOf("releaseDraft: true");
    assert.ok(!workflow.includes("releaseDraft: false"));
    indexOf("--draft=false");
  });

  it("generates and validates production updater configuration", () => {
    indexOf("create-release-config.py");
    indexOf("check-tauri-config.mjs");
    indexOf("--require-updater");
    indexOf("steps.updater_config.outputs.config_args");
  });

  it("imports the Windows certificate only for production", () => {
    indexOf("import-windows-certificate.ps1");
    indexOf("steps.windows_certificate.outputs.config_args");
    indexOf("require_signing == 'true' && secrets.WINDOWS_CERTIFICATE");
  });

  it("requires the sidecar for production builds", () => {
    indexOf("steps.mode.outputs.require_sidecar");
  });
});
