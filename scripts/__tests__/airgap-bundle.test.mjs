#!/usr/bin/env node
/** Offline unit tests for the air-gap builder/verifier. Apache-2.0. */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import {
  BUNDLE_ROOT, CHECKSUM_PATH, EXECUTABLE_FILES, MANIFEST_PATH, REQUIRED_FILES,
  buildBundle, packTarGz, sha256, unpackTarGz,
} from "../build-airgap-bundle.mjs";
import { verifyArchive } from "../verify-airgap-bundle.mjs";

const repo = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const tempBase = resolve(repo, "../../.tmp");
const verifyScript = join(repo, "scripts/verify-airgap-bundle.mjs");
const COMMIT = "a".repeat(40);
let sequence = 0;

function tempDir() {
  mkdirSync(tempBase, { recursive: true });
  return mkdtempSync(join(tempBase, `airgap-test-${process.pid}-${sequence++}-`));
}

function put(root, path, data) {
  const target = join(root, path);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, data);
}

function fixture(t) {
  const root = tempDir();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  put(root, "package.json", JSON.stringify({ name: "@dirgha/code", version: "2.1.15" }));
  put(root, "package-lock.json", JSON.stringify({ name: "@dirgha/code", lockfileVersion: 3, packages: {} }));
  put(root, "packages/control-plane/package.json", JSON.stringify({ name: "@dirgha/control-plane", version: "0.1.0" }));
  put(root, "packages/control-plane/package-lock.json", JSON.stringify({ name: "@dirgha/control-plane", lockfileVersion: 3, packages: {} }));
  put(root, "packages/control-plane/src/server.ts", "export const ok = true;\n");
  put(root, "packages/integrations/src/audit.mjs", "export const audit = true;\n");
  put(root, "packages/integrations/src/events.mjs", "export const events = true;\n");
  put(root, "packages/integrations/src/vault.mjs", "export const vault = true;\n");
  put(root, "src/spend/ledger.ts", "export const ledger = true;\n");
  put(root, "src/evidence/canonical.ts", "export const canonical = true;\n");
  put(root, "deploy/Dockerfile", "FROM scratch\n");
  put(root, "deploy/compose/docker-compose.yml", "services: {}\n");
  put(root, "deploy/airgap/.env.example", "DIRGHA_MASTER_KEY=\n");
  put(root, "deploy/airgap/README.md", "# Fixture\n");
  for (const script of ["build-airgap-bundle.mjs", "verify-airgap-bundle.mjs"]) {
    mkdirSync(join(root, "scripts"), { recursive: true });
    copyFileSync(join(repo, "scripts", script), join(root, "scripts", script));
  }
  return root;
}

async function buildFixture(root) {
  const output = join(root, "out", "fixture.tar.gz");
  return await buildBundle({ root, output, commit: COMMIT, version: "2.1.15", platform: "linux/amd64", includeImage: false });
}

function rewrite(archive, mutate) {
  const files = unpackTarGz(readFileSync(archive));
  mutate(files);
  return packTarGz(files);
}

function verifyCli(path, ...args) {
  return spawnSync(process.execPath, [verifyScript, "--bundle", path, ...args], { encoding: "utf8" });
}

test("tiny fixture bundle verifies through API and CLI with exit 0", async (t) => {
  const root = fixture(t);
  const result = await buildFixture(root);
  const verified = verifyArchive(readFileSync(result.output));
  assert.equal(verified.valid, true);
  assert.equal(verified.version, "2.1.15");
  assert.equal(verified.commit, COMMIT);
  assert.equal(verified.platform, "linux/amd64");
  assert.equal(verified.image, "not-included");
  const cli = verifyCli(result.output, "--version", "2.1.15", "--commit", COMMIT, "--platform", "linux/amd64");
  assert.equal(cli.status, 0, cli.stderr);
  assert.equal(JSON.parse(cli.stdout).valid, true);
});

test("builder CLI creates a source-only bundle without requiring Docker", async (t) => {
  const root = fixture(t);
  const output = join(root, "cli", "fixture.tar.gz");
  const cli = spawnSync(process.execPath, [join(root, "scripts/build-airgap-bundle.mjs"), "--root", root, "--output", output, "--commit", COMMIT, "--no-image"], { encoding: "utf8" });
  assert.equal(cli.status, 0, cli.stderr);
  assert.equal(JSON.parse(cli.stdout).image, "not-included");
  assert.equal(verifyArchive(readFileSync(output)).valid, true);
});

test("the source bundle carries the Dockerfile's repository-path import closure", async (t) => {
  const root = fixture(t);
  const { output } = await buildFixture(root);
  const files = unpackTarGz(readFileSync(output));
  for (const rel of [
    "packages/integrations/src/audit.mjs",
    "packages/integrations/src/events.mjs",
    "packages/integrations/src/vault.mjs",
    "src/spend/ledger.ts",
    "src/evidence/canonical.ts",
  ]) {
    assert.ok(files.has(`${BUNDLE_ROOT}/${rel}`), `bundle is missing ${rel}`);
  }
});

test("a tampered file fails its checksum in API and CLI", async (t) => {
  const root = fixture(t);
  const { output } = await buildFixture(root);
  const tampered = join(root, "tampered.tar.gz");
  writeFileSync(tampered, rewrite(output, (files) => {
    const path = `${BUNDLE_ROOT}/packages/control-plane/src/server.ts`;
    files.set(path, { data: Buffer.from("export const ok = null;\n"), mode: 0o644 });
  }));
  assert.throws(() => verifyArchive(readFileSync(tampered)), /manifest checksum mismatch/);
  assert.equal(verifyCli(tampered).status, 1);
});

test("path traversal is rejected without extraction", async (t) => {
  const root = fixture(t);
  const { output } = await buildFixture(root);
  const malicious = join(root, "traversal.tar.gz");
  writeFileSync(malicious, rewrite(output, (files) => {
    files.set(`${BUNDLE_ROOT}/../escape`, { data: Buffer.from("owned"), mode: 0o644 });
  }));
  assert.throws(() => verifyArchive(readFileSync(malicious)), /unsafe bundle path/);
  assert.equal(verifyCli(malicious).status, 1);
});

test("extra executables are rejected even with fresh checksums", async (t) => {
  const root = fixture(t);
  const { output } = await buildFixture(root);
  const malicious = join(root, "executable.tar.gz");
  writeFileSync(malicious, rewrite(output, (files) => {
    const path = `${BUNDLE_ROOT}/extra.sh`;
    const data = Buffer.from("#!/bin/sh\necho no\n");
    files.set(path, { data, mode: 0o755 });
    const manifest = JSON.parse(files.get(MANIFEST_PATH).data);
    manifest.files.push({ path, bytes: data.length, mode: "0755", sha256: sha256(data) });
    manifest.files.sort((a, b) => a.path.localeCompare(b.path));
    files.set(MANIFEST_PATH, { data: Buffer.from(JSON.stringify(manifest, null, 2) + "\n"), mode: 0o644 });
    const checksums = [...files.entries()].filter(([name]) => name !== CHECKSUM_PATH)
      .sort(([a], [b]) => a < b ? -1 : 1)
      .map(([name, entry]) => `${sha256(entry.data)}  ${name}`).join("\n") + "\n";
    files.set(CHECKSUM_PATH, { data: Buffer.from(checksums), mode: 0o644 });
  }));
  assert.throws(() => verifyArchive(readFileSync(malicious)), /unexpected executable/);
});

test("manifest ordering and source bundle bytes are deterministic", async (t) => {
  const root = fixture(t);
  const first = await buildFixture(root);
  const bytes = readFileSync(first.output);
  const manifest = JSON.parse(unpackTarGz(bytes).get(MANIFEST_PATH).data);
  const paths = manifest.files.map((entry) => entry.path);
  assert.deepEqual(paths, [...paths].sort());
  const second = await buildFixture(root);
  assert.deepEqual(readFileSync(second.output), bytes);
  assert.deepEqual(JSON.parse(unpackTarGz(readFileSync(second.output)).get(MANIFEST_PATH).data), manifest);
});

test("missing input exits 2 and missing required file exits 1", async (t) => {
  assert.equal(verifyCli(join(tempBase, "does-not-exist.tar.gz")).status, 2);
  const root = fixture(t);
  const { output } = await buildFixture(root);
  const missing = join(root, "missing.tar.gz");
  writeFileSync(missing, rewrite(output, (files) => {
    files.delete(REQUIRED_FILES.find((path) => path.endsWith("deploy/Dockerfile")));
  }));
  assert.equal(verifyCli(missing).status, 1);
});

test("SHA256SUMS tampering is rejected", async (t) => {
  const root = fixture(t);
  const { output } = await buildFixture(root);
  const tampered = join(root, "checksum.tar.gz");
  writeFileSync(tampered, rewrite(output, (files) => {
    const entry = files.get(CHECKSUM_PATH);
    const lines = entry.data.toString("utf8").trimEnd().split("\n");
    lines[0] = "0".repeat(64) + lines[0].slice(64);
    files.set(CHECKSUM_PATH, { data: Buffer.from(lines.join("\n") + "\n"), mode: 0o644 });
  }));
  assert.throws(() => verifyArchive(readFileSync(tampered)), /checksum mismatch/);
  assert.equal(verifyCli(tampered).status, 1);
});

test("manifest version mismatch against the CLI expectation exits 1", async (t) => {
  const root = fixture(t);
  const { output } = await buildFixture(root);
  const result = verifyCli(output, "--version", "9.9.9");
  assert.equal(result.status, 1);
  assert.match(result.stderr, /version does not match/);
});

test("builder refuses environment files, user data, credentials, and symlinks", async (t) => {
  for (const path of ["packages/control-plane/src/local.env", "packages/control-plane/src/.env.production.example", "packages/control-plane/src/data/user.db", "packages/control-plane/src/id_rsa", "packages/control-plane/src/node_modules/pkg/index.js"]) {
    const root = fixture(t);
    put(root, path, "must never ship\n");
    await assert.rejects(() => buildFixture(root), /refusing to bundle/, path);
  }
  const root = fixture(t);
  mkdirSync(join(root, "linked-directory"));
  symlinkSync(join(root, "linked-directory"), join(root, "packages/control-plane/src/link-dir"), process.platform === "win32" ? "junction" : "dir");
  await assert.rejects(() => buildFixture(root), /symbolic links/);
});

test("a working-directory .env is outside the allowlist and never shipped", async (t) => {
  const root = fixture(t);
  put(root, ".env", "DIRGHA_MASTER_KEY=must-not-ship\n");
  const { output } = await buildFixture(root);
  const files = unpackTarGz(readFileSync(output));
  assert.equal(files.has(`${BUNDLE_ROOT}/.env`), false);
  assert.equal([...files.keys()].some((path) => path.endsWith("/.env")), false);
});

test("only the two documented scripts have executable tar modes", async (t) => {
  const root = fixture(t);
  const { output } = await buildFixture(root);
  const files = unpackTarGz(readFileSync(output));
  assert.deepEqual([...files].filter(([, entry]) => (entry.mode & 0o111) !== 0).map(([path]) => path).sort(), [...EXECUTABLE_FILES].sort());
});
