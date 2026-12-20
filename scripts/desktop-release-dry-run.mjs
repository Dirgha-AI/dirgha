#!/usr/bin/env node
/**
 * Offline dry-run for the Dirgha Desktop downloadable release pipeline.
 *
 * Validates, without network access or a Rust toolchain:
 *   1. version metadata alignment (package.json / tauri.conf.json / Cargo.toml);
 *   2. packaging config via check-tauri-config.mjs (icons, targets, CSP,
 *      capabilities, updater placeholder);
 *   3. the release manifest schema and an in-memory conforming fixture
 *      (including refusal of a fixture with a missing digest);
 *   4. the release workflow contract (tag trigger, matrix, signing secrets,
 *      checksums, SBOM, draft release upload, explicit dry-run mode).
 *
 * Signing/notarization secrets are reported as present or absent. They are
 * never required for the offline dry-run; pass --require-secrets to make their
 * absence a hard failure before attempting a production build.
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const scriptsDir = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(scriptsDir, "..");
const desktopRoot = resolve(repoRoot, "desktop");
const desktopScripts = resolve(desktopRoot, "scripts");
const requireSecrets = process.argv.includes("--require-secrets");

const failures = [];
const notes = [];

function check(condition, message) {
  if (!condition) failures.push(message);
  return condition;
}

function readJson(path) {
  return JSON.parse(readFileSync(path, "utf8"));
}

// --- 1. Version alignment --------------------------------------------------
const pkg = readJson(resolve(desktopRoot, "package.json"));
const tauriConf = readJson(resolve(desktopRoot, "src-tauri", "tauri.conf.json"));
const cargoToml = readFileSync(resolve(desktopRoot, "src-tauri", "Cargo.toml"), "utf8");
const cargoVersion = cargoToml.match(/^\s*version\s*=\s*"([^"]+)"\s*$/m)?.[1];
const desktopLock = readJson(resolve(desktopRoot, "package-lock.json"));
const cargoLock = readFileSync(resolve(desktopRoot, "src-tauri", "Cargo.lock"), "utf8");
const cargoLockVersion = cargoLock.match(
  /name = "dirgha-desktop"\r?\nversion = "([^"]+)"/,
)?.[1];

check(/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(pkg.version ?? ""), "desktop/package.json version must be semver");
check(tauriConf.version === pkg.version, `tauri.conf.json version (${tauriConf.version}) must equal package.json (${pkg.version})`);
check(cargoVersion === pkg.version, `Cargo.toml version (${cargoVersion}) must equal package.json (${pkg.version})`);
check(desktopLock.version === pkg.version, `desktop/package-lock.json version (${desktopLock.version}) must equal package.json (${pkg.version})`);
check(desktopLock.packages?.[""]?.version === pkg.version, "desktop/package-lock.json packages[\"\"].version must equal package.json");
check(cargoLockVersion === pkg.version, `desktop/src-tauri/Cargo.lock dirgha-desktop version (${cargoLockVersion}) must equal package.json (${pkg.version})`);

// --- 2. Packaging config ---------------------------------------------------
for (const script of ["check-version.mjs", "check-tauri-config.mjs"]) {
  try {
    const output = execFileSync(process.execPath, [resolve(desktopScripts, script)], {
      cwd: desktopRoot,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    notes.push(`${script}: ${output.trim().split("\n").at(-1)}`);
  } catch (error) {
    const detail = error.stderr?.toString().trim() || error.message;
    failures.push(`${script} failed: ${detail}`);
  }
}

// --- 3. Release manifest schema + fixture ----------------------------------
const manifestSchema = readJson(resolve(desktopRoot, "release-manifest.json"));
const supportedPlatforms = ["macos-arm64", "macos-x64", "windows-x64", "linux-x64"];
const schemaRequired = manifestSchema.required ?? [];
for (const field of ["schemaVersion", "version", "channel", "minSupportedVersion", "notesUrl", "platforms"]) {
  check(schemaRequired.includes(field), `release-manifest.json schema must require ${field}`);
}
check(
  JSON.stringify(manifestSchema.properties?.channel?.enum) === JSON.stringify(["stable", "beta"]),
  "release-manifest.json schema channel enum must be stable/beta",
);
const schemaPlatforms = Object.keys(manifestSchema.properties?.platforms?.properties ?? {}).sort();
check(
  JSON.stringify(schemaPlatforms) === JSON.stringify([...supportedPlatforms].sort()),
  `release-manifest.json schema platforms must be exactly ${supportedPlatforms.join(", ")}`,
);
const artifactRequired = manifestSchema.$defs?.artifact?.required ?? [];
for (const field of ["url", "sha256", "size", "signature"]) {
  check(artifactRequired.includes(field), `release-manifest.json artifact schema must require ${field}`);
}

// Minimal structural validation mirroring the TypeScript validator's shape
// rules, used to prove a conforming manifest passes and a missing digest fails.
function manifestShapeIssues(manifest, schema) {
  const issues = [];
  if (typeof manifest !== "object" || manifest === null || Array.isArray(manifest)) {
    return ["not-object"];
  }
  for (const field of schema.required ?? []) {
    if (!(field in manifest)) issues.push(`missing-${field}`);
  }
  if (!(schema.properties?.channel?.enum ?? []).includes(manifest.channel)) {
    issues.push("channel-unknown");
  }
  if (typeof manifest.notesUrl !== "string" || !manifest.notesUrl.startsWith("https://")) {
    issues.push("notes-url-invalid");
  }
  if (typeof manifest.platforms !== "object" || manifest.platforms === null) {
    issues.push("platforms-missing");
    return issues;
  }
  for (const [platform, artifact] of Object.entries(manifest.platforms)) {
    if (!supportedPlatforms.includes(platform)) {
      issues.push(`platform-unknown:${platform}`);
      continue;
    }
    for (const field of schema.$defs?.artifact?.required ?? []) {
      if (artifact == null || !(field in artifact)) issues.push(`missing-${platform}.${field}`);
    }
    if (artifact?.sha256 !== undefined && !/^[a-f0-9]{64}$/i.test(String(artifact.sha256))) {
      issues.push(`sha256-invalid:${platform}`);
    }
    if (artifact?.size !== undefined && (!Number.isSafeInteger(artifact.size) || artifact.size <= 0)) {
      issues.push(`size-invalid:${platform}`);
    }
    if (artifact?.signature !== undefined && String(artifact.signature).length < 16) {
      issues.push(`signature-invalid:${platform}`);
    }
    if (artifact?.url !== undefined && !String(artifact.url).startsWith("https://")) {
      issues.push(`artifact-url-invalid:${platform}`);
    }
  }
  return issues;
}

const fixture = {
  schemaVersion: 1,
  version: pkg.version,
  channel: "stable",
  minSupportedVersion: "2.0.0",
  notesUrl: `https://dirgha.ai/releases/desktop-v${pkg.version}`,
  platforms: Object.fromEntries(
    supportedPlatforms.map((platform) => [
      platform,
      {
        url: `https://downloads.dirgha.ai/${pkg.version}/${platform}/installer`,
        sha256: "0".repeat(64),
        size: 1,
        signature: "ZHJ5LXJ1bi1zaWduYXR1cmU=",
      },
    ]),
  ),
};
check(
  manifestShapeIssues(fixture, manifestSchema).length === 0,
  "release-manifest.json schema rejected a conforming fixture manifest",
);
const badFixture = {
  ...fixture,
  platforms: {
    "linux-x64": {
      url: fixture.platforms["linux-x64"].url,
      size: 1,
      signature: fixture.platforms["linux-x64"].signature,
    },
  },
};
check(
  manifestShapeIssues(badFixture, manifestSchema).includes("missing-linux-x64.sha256"),
  "release-manifest.json schema must reject a manifest with a missing sha256",
);

// --- 4. Workflow contract --------------------------------------------------
const workflowPath = resolve(repoRoot, ".github", "workflows", "desktop-release.yml");
const workflow = readFileSync(workflowPath, "utf8");
const workflowFragments = [
  ["tag trigger", 'tags: ["desktop-v*"]'],
  ["workflow_dispatch", "workflow_dispatch:"],
  ["dry-run input", "dry_run:"],
  ["dry-run job", "desktop-release-dry-run.mjs"],
  ["macOS runner", "os: macos-latest"],
  ["Linux runner", "os: ubuntu-22.04"],
  ["Windows runner", "os: windows-latest"],
  ["Tauri build action", "tauri-apps/tauri-action@"],
  ["environment validator", "validate-release-environment.py"],
  ["bundle verifier", "verify-release-bundle.py"],
  ["checksums", "SHA256SUMS.txt"],
  ["SBOM CycloneDX", "sbom-desktop.cdx.json"],
  ["SBOM SPDX", "sbom-desktop.spdx.json"],
  ["draft release", "releaseDraft: true"],
  ["release upload", "gh release upload"],
  ["updater overlay", "create-release-config.py"],
];
for (const [label, fragment] of workflowFragments) {
  check(workflow.includes(fragment), `desktop-release.yml is missing ${label} (${fragment})`);
}
check(!workflow.includes("releaseDraft: false"), "desktop-release.yml must never publish a non-draft release");

// --- Signing / notarization secrets ---------------------------------------
const signingSecrets = [
  "TAURI_SIGNING_PRIVATE_KEY",
  "TAURI_UPDATER_PUBLIC_KEY",
  "APPLE_CERTIFICATE",
  "APPLE_CERTIFICATE_PASSWORD",
  "APPLE_ID",
  "APPLE_PASSWORD",
  "APPLE_TEAM_ID",
  "WINDOWS_CERTIFICATE",
  "WINDOWS_CERTIFICATE_PASSWORD",
  "LINUX_GPG_PRIVATE_KEY",
  "LINUX_GPG_KEY_ID",
  "APPIMAGETOOL_SIGN_PASSPHRASE",
];
const missingSecrets = signingSecrets.filter(
  (name) => !process.env[name] || process.env[name].trim() === "",
);
if (missingSecrets.length > 0) {
  const message =
    `Signing/notarization secrets absent (${missingSecrets.length}/${signingSecrets.length}): ` +
    missingSecrets.join(", ") +
    ". Required for production tag builds; not required for this offline dry-run.";
  if (requireSecrets) failures.push(message);
  else notes.push(message);
}

// --- Report ---------------------------------------------------------------
const mode = "offline dry-run (no network, no Rust build, no secrets required)";
if (failures.length > 0) {
  console.error(`Desktop release dry-run FAILED [${mode}]`);
  for (const failure of failures) console.error(`  - ${failure}`);
  process.exit(1);
}
console.log(`Desktop release dry-run passed [${mode}]`);
console.log(`  version: ${pkg.version}`);
for (const note of notes) console.log(`  - ${note}`);
console.log("  - release-manifest.json schema: valid (conforming fixture accepted, missing digest rejected)");
console.log(`  - workflow: ${workflowFragments.length} contract fragments present`);
