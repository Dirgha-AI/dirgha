import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { REPO_ROOT, imageTags, publishCommands, readVersionVector } from "../publish-image.mjs";

const SCRIPT = path.join(REPO_ROOT, "scripts", "publish-image.mjs");
const VECTOR_FILES = [
  "package.json",
  "package-lock.json",
  "modules.manifest.json",
  "desktop/package.json",
  "desktop/src-tauri/tauri.conf.json",
  "desktop/src-tauri/Cargo.toml",
  "deploy/helm/dirgha/Chart.yaml",
  "deploy/helm/dirgha/values.yaml",
  "deploy/terraform/dirgha-release/variables.tf",
  "deploy/aws/ecs-task-definition.json",
  "deploy/gcp/cloud-run.yaml",
  "deploy/azure/container-app.yaml",
];

function vectorFixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "dirgha-vector-"));
  for (const rel of VECTOR_FILES) {
    const dest = path.join(root, rel);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(path.join(REPO_ROOT, rel), dest);
  }
  return root;
}

test("the repository version vector agrees and yields version-derived tags", () => {
  const vector = readVersionVector(REPO_ROOT);
  const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "package.json"), "utf8"));
  assert.equal(vector.version, pkg.version);
  assert.equal(vector.tag, `v${pkg.version}`);
  assert.ok(vector.sources.length >= 15);
  const tags = imageTags(vector);
  assert.ok(tags.includes(vector.version));
  assert.ok(tags.includes(`v${vector.version}`));
  assert.ok(tags.includes("latest"));
  assert.equal(new Set(tags).size, tags.length);
  assert.ok(tags.some((t) => t.startsWith("sha-")));
});

test("prerelease versions do not move latest or the major.minor tag", () => {
  const tags = imageTags({ version: "2.3.0-rc.1", commit: "abcdef0123456789" });
  assert.deepEqual(tags, ["2.3.0-rc.1", "v2.3.0-rc.1", "sha-abcdef012345"]);
});

test("publish commands pin the digest and only sign keyless", () => {
  const vector = { version: "2.2.10", commit: "abcdef0123456789" };
  const { commands } = publishCommands({ repository: "ghcr.io/dirgha/control-plane", vector, sbom: "sbom.cdx.json" });
  assert.match(commands[0], /docker buildx build --push/);
  assert.match(commands[0], /--provenance mode=max --sbom true/);
  assert.ok(commands.some((c) => c.startsWith("cosign sign --yes ghcr.io/dirgha/control-plane@")));
  assert.ok(commands.some((c) => c.startsWith("cosign attest --yes --predicate sbom.cdx.json --type cyclonedx")));
  assert.ok(!commands.join("\n").includes("--key "));
});

test("a stale version source fails closed with the file and its version", () => {
  const root = vectorFixture();
  try {
    const valuesPath = path.join(root, "deploy/helm/dirgha/values.yaml");
    fs.writeFileSync(valuesPath, fs.readFileSync(valuesPath, "utf8").replace(/tag: "[^"]+"/, 'tag: "9.9.9"'));
    assert.throws(
      () => readVersionVector(root),
      (err) => /version vector mismatch/.test(err.message) && /values\.yaml: 9\.9\.9/.test(err.message),
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("the release workflow publishes fully qualified image references and requires a tag", () => {
  const workflow = fs.readFileSync(path.join(REPO_ROOT, ".github/workflows/container-publish.yml"), "utf8");
  assert.match(workflow, /v\.repository \+ ":" \+ t/);
  assert.match(workflow, /publish requires a v\* tag push or workflow_dispatch with a tag input/);
  assert.match(workflow, /cosign sign --yes/);
  assert.match(workflow, /cosign verify-attestation --type cyclonedx/);
  assert.match(workflow, /gh attestation verify/);
});

test("the CLI prints tags and refuses a tag that disagrees with the vector", () => {
  const ok = spawnSync(process.execPath, [SCRIPT, "--json"], { encoding: "utf8" });
  assert.equal(ok.status, 0, ok.stderr);
  const parsed = JSON.parse(ok.stdout);
  assert.equal(parsed.repository, "ghcr.io/dirgha/control-plane");
  assert.ok(parsed.tags.includes(`v${parsed.version}`));

  const tags = spawnSync(process.execPath, [SCRIPT, "--print-tags"], { encoding: "utf8" });
  assert.equal(tags.status, 0, tags.stderr);
  assert.ok(tags.stdout.trim().split("\n").includes(parsed.version));

  const bad = spawnSync(process.execPath, [SCRIPT, "--expect-tag", "v9.9.9"], { encoding: "utf8" });
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /does not match the version vector/);

  const dry = spawnSync(process.execPath, [SCRIPT, "--dry-run"], { encoding: "utf8" });
  assert.equal(dry.status, 0, dry.stderr);
  assert.match(dry.stdout, /Dry run/);
  assert.match(dry.stdout, /cosign sign --yes/);
});
