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
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

import {
  generateKeyPair,
  parsePublicKey,
  signPayload,
  verifySignature,
} from "../desktop/scripts/updater-signature.mjs";

const scriptsDir = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(scriptsDir, "..");
const desktopRoot = resolve(repoRoot, "desktop");
const desktopScripts = resolve(desktopRoot, "scripts");
const requireSecrets = process.argv.includes("--require-secrets");
const argumentValue = (name) => {
  const index = process.argv.indexOf(name);
  return index === -1 ? null : process.argv[index + 1];
};
const manifestToValidate = argumentValue("--manifest");
const feedToValidate = argumentValue("--feed");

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

// --- 3b. Updater channel wiring -------------------------------------------
const publicKeyPath = resolve(desktopRoot, "src-tauri", "updater.pubkey");
let publicKeyText = "";
try {
  publicKeyText = readFileSync(publicKeyPath, "utf8");
} catch {
  failures.push(
    "desktop/src-tauri/updater.pubkey is missing; generate it with desktop/scripts/generate-updater-key.mjs",
  );
}
let updaterPublicKey = null;
if (publicKeyText !== "") {
  try {
    updaterPublicKey = parsePublicKey(publicKeyText);
    notes.push(`updater public key: minisign key id ${updaterPublicKey.keyId.toString("hex")}`);
  } catch (error) {
    failures.push(`desktop/src-tauri/updater.pubkey is not a minisign key: ${error.message}`);
  }
}
const checkedInUpdater = tauriConf.plugins?.updater ?? {};
if (updaterPublicKey) {
  const expected = Buffer.from(publicKeyText, "utf8").toString("base64");
  check(
    checkedInUpdater.pubkey === expected,
    "tauri.conf.json plugins.updater.pubkey must be the base64 of src-tauri/updater.pubkey",
  );
}
const updaterEndpoints = checkedInUpdater.endpoints ?? [];
check(
  Array.isArray(updaterEndpoints) && updaterEndpoints.length > 0,
  "tauri.conf.json plugins.updater.endpoints must list the update feed",
);
for (const endpoint of updaterEndpoints) {
  check(
    typeof endpoint === "string" && endpoint.startsWith("https://"),
    `updater endpoint must be HTTPS: ${endpoint}`,
  );
  check(
    typeof endpoint === "string" && endpoint.endsWith("/latest.json"),
    `updater endpoint must serve latest.json: ${endpoint}`,
  );
}

// --- 3c. Manifest generation from SHA256SUMS + signatures ------------------
// The release job generates release-manifest.json + latest.json from the
// checksums and .sig files Tauri writes. Reproduce that offline on a synthetic
// release so the generator and the verifier are exercised before a tag build.
const fixtureArtifacts = {
  "macos-arm64": "Dirgha_0.0.0-fixture_aarch64.app.tar.gz",
  "windows-x64": "Dirgha_0.0.0-fixture_x64-setup.exe",
  "linux-x64": "Dirgha_0.0.0-fixture_amd64.AppImage.tar.gz",
};
const updaterTargets = {
  "macos-arm64": "darwin-aarch64",
  "windows-x64": "windows-x86_64",
  "linux-x64": "linux-x86_64",
};
const fixtureDir = mkdtempSync(join(tmpdir(), "dirgha-release-dry-run-"));
try {
  const keypair = generateKeyPair();
  const fixturePublicKey = parsePublicKey(keypair.publicKeyText);
  const artifactsDir = resolve(fixtureDir, "installers");
  mkdirSync(artifactsDir, { recursive: true });
  const checksumLines = [];
  for (const [platform, name] of Object.entries(fixtureArtifacts)) {
    const data = Buffer.from(`dry-run installer for ${platform}\n`.repeat(16));
    writeFileSync(join(artifactsDir, name), data);
    checksumLines.push(`${createHash("sha256").update(data).digest("hex")}  ${name}`);
    const signature = signPayload({
      seed: keypair.seed,
      keyId: keypair.keyId,
      data,
      trustedComment: "timestamp:1\tfile:dry-run\thashed",
    });
    writeFileSync(
      join(artifactsDir, `${name}.sig`),
      Buffer.from(signature.text, "utf8").toString("base64"),
    );
  }
  writeFileSync(join(fixtureDir, "SHA256SUMS.txt"), `${checksumLines.join("\n")}\n`);
  writeFileSync(join(fixtureDir, "updater.pubkey"), keypair.publicKeyText);

  const generatedManifest = resolve(fixtureDir, "release-manifest.json");
  const generatedFeed = resolve(fixtureDir, "latest.json");
  try {
    execFileSync(
      process.execPath,
      [
        resolve(desktopScripts, "run-python.mjs"),
        resolve(desktopScripts, "generate-release-manifest.py"),
        "--checksums",
        resolve(fixtureDir, "SHA256SUMS.txt"),
        "--artifacts-dir",
        artifactsDir,
        "--public-key",
        resolve(fixtureDir, "updater.pubkey"),
        "--version",
        "0.0.0",
        "--channel",
        "stable",
        "--notes-url",
        "https://dirgha.ai/releases/desktop-v0.0.0",
        "--download-base-url",
        "https://github.com/Dirgha-AI/dirgha/releases/download/desktop-v0.0.0",
        "--published-at",
        "2026-01-01T00:00:00Z",
        "--required-platforms",
        Object.keys(fixtureArtifacts).join(","),
        "--manifest-out",
        generatedManifest,
        "--feed-out",
        generatedFeed,
      ],
      { cwd: repoRoot, stdio: ["ignore", "pipe", "pipe"] },
    );
    notes.push("release manifest generator: produced manifest + updater feed from checksums and signatures");
  } catch (error) {
    failures.push(
      `release manifest generator failed: ${
        error.stderr?.toString().trim() || error.message
      }`,
    );
  }

  if (readFileIfPresent(generatedManifest)) {
    const manifest = readJson(generatedManifest);
    const issues = manifestShapeIssues(manifest, manifestSchema);
    check(
      issues.length === 0,
      `generated release manifest does not satisfy the checked-in schema: ${issues.join(", ")}`,
    );
    check(
      Object.keys(manifest.platforms ?? {}).length === Object.keys(fixtureArtifacts).length,
      "generated manifest must cover every fixture platform",
    );
    const feed = readJson(generatedFeed);
    for (const platform of Object.keys(fixtureArtifacts)) {
      const artifact = manifest.platforms[platform];
      const target = updaterTargets[platform];
      check(
        feed.platforms?.[target]?.signature === artifact?.signature,
        `updater feed signature for ${target} must match the manifest`,
      );
      check(
        feed.platforms?.[target]?.url === artifact?.url,
        `updater feed URL for ${target} must match the manifest`,
      );
      try {
        verifySignature({
          publicKey: fixturePublicKey,
          signature: Buffer.from(artifact.signature, "base64").toString("utf8"),
          data: readFileSync(join(artifactsDir, fixtureArtifacts[platform])),
        });
      } catch (error) {
        failures.push(`generated ${platform} signature does not verify: ${error.message}`);
      }
    }
    notes.push("release manifest generator: manifest and feed verify against the release public key");
  }
} finally {
  rmSync(fixtureDir, { recursive: true, force: true });
}

function readFileIfPresent(path) {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return null;
  }
}

// --- 3d. Validate a manifest this run generated in CI ---------------------
if (manifestToValidate) {
  const manifestText = readFileIfPresent(resolve(manifestToValidate));
  if (manifestText === null) {
    failures.push(`--manifest ${manifestToValidate} does not exist`);
  } else {
    try {
      const issues = manifestShapeIssues(JSON.parse(manifestText), manifestSchema);
      check(
        issues.length === 0,
        `generated release manifest ${manifestToValidate} is invalid: ${issues.join(", ")}`,
      );
      notes.push(`validated generated manifest ${manifestToValidate}`);
    } catch (error) {
      failures.push(`--manifest ${manifestToValidate} is not JSON: ${error.message}`);
    }
  }
  if (feedToValidate) {
    const feedText = readFileIfPresent(resolve(feedToValidate));
    if (feedText === null) {
      failures.push(`--feed ${feedToValidate} does not exist`);
    } else {
      try {
        const feed = JSON.parse(feedText);
        const targets = Object.keys(feed.platforms ?? {});
        check(targets.length > 0, `updater feed ${feedToValidate} has no platforms`);
        check(
          typeof feed.version === "string" && feed.version !== "",
          `updater feed ${feedToValidate} has no version`,
        );
        for (const target of targets) {
          check(
            typeof feed.platforms[target]?.signature === "string" &&
              feed.platforms[target].signature.length >= 16,
            `updater feed ${feedToValidate} ${target} has no signature`,
          );
          check(
            typeof feed.platforms[target]?.url === "string" &&
              feed.platforms[target].url.startsWith("https://"),
            `updater feed ${feedToValidate} ${target} has no HTTPS URL`,
          );
        }
        notes.push(`validated generated updater feed ${feedToValidate}`);
      } catch (error) {
        failures.push(`--feed ${feedToValidate} is not JSON: ${error.message}`);
      }
    }
  }
}

// --- 4. Workflow contract --------------------------------------------------
const workflowPath = resolve(repoRoot, ".github", "workflows", "desktop-release.yml");
const workflow = readFileSync(workflowPath, "utf8");
const workflowFragments = [
  ["tag trigger", 'tags: ["desktop-v*", "desktop-preview-v*"]'],
  ["preview tag trigger", "desktop-preview-v*"],
  ["unsigned preview mode", "unsigned-preview"],
  ["preview validator flag", "--preview"],
  ["build provenance attestation", "attest-build-provenance"],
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
  ["manifest generator", "generate-release-manifest.py"],
  ["manifest signature verifier", "verify-updater-signature.mjs"],
  ["signed manifest upload", "release-manifest.json"],
  ["updater feed upload", "latest.json"],
  ["published updater key", "updater.pubkey"],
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
