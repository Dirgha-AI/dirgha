/**
 * Tests for scripts/check-modules-manifest.mjs — run with:
 *   node --test scripts/check-modules-manifest.test.mjs
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { validateModulesManifest } from "./check-modules-manifest.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SCRIPT = path.join(HERE, "check-modules-manifest.mjs");
const REPO_ROOT = path.dirname(HERE);

function validManifest(dirghaVersion = "2.2.3") {
  return {
    schema: "dirgha.modules.v1",
    updatedAt: "2026-12-19",
    modules: [
      {
        id: "dirgha",
        displayName: "Dirgha",
        repoAlias: "dirgha",
        role: "The computer",
        status: "built-in",
        version: dirghaVersion,
        source: "package.json",
        verifiedAt: "2026-12-19",
        license: "Apache-2.0",
        install: "npm install -g @dirgha/code",
        detect: { kind: "builtin" },
      },
      {
        id: "witness",
        displayName: "Dirgha Witness (Hetu)",
        repoAlias: "hetu",
        role: "Witness adjudication",
        status: "separate",
        version: null,
        source: null,
        verifiedAt: "2026-12-19",
        license: "Apache-2.0",
        install: "source install",
        detect: { kind: "none" },
      },
    ],
  };
}

function makeRoot(t, { pkgVersion = "2.2.3", docs = false } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "modules-manifest-test-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  if (pkgVersion) {
    fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ name: "@dirgha/code", version: pkgVersion }));
  }
  if (docs) {
    fs.mkdirSync(path.join(root, "design"), { recursive: true });
    fs.copyFileSync(
      path.join(REPO_ROOT, "design", "modules.schema.json"),
      path.join(root, "design", "modules.schema.json"),
    );
    fs.mkdirSync(path.join(root, "docs"), { recursive: true });
    fs.writeFileSync(
      path.join(root, "docs", "MODULES.md"),
      "# Modules\nmodules.manifest.json\nDirgha\ndirgha\nDirgha Witness (Hetu)\nwitness\n",
    );
    fs.writeFileSync(
      path.join(root, "docs", "RELEASES.md"),
      "# Releases\ndocs/compatibility/README.md\nmodules.manifest.json\n",
    );
  }
  return root;
}

function writeManifest(root, manifest) {
  const file = path.join(root, "modules.manifest.json");
  fs.writeFileSync(file, JSON.stringify(manifest, null, 2));
  return file;
}

function runScript(...args) {
  return spawnSync(process.execPath, [SCRIPT, ...args], { encoding: "utf8" });
}

function assertValid(manifest, root, extra = ["--no-docs"]) {
  const file = writeManifest(root, manifest);
  return runScript("--manifest", file, "--root", root, ...extra);
}

test("the repository manifest passes the gate", () => {
  const result = runScript();
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /modules manifest ok: 12 module\(s\)/);
});

test("a valid fixture manifest passes and --json reports ok", (t) => {
  const root = makeRoot(t, { docs: true });
  const file = writeManifest(root, validManifest());
  const result = runScript("--manifest", file, "--root", root);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /modules manifest ok: 2 module\(s\)/);

  const json = runScript("--manifest", file, "--root", root, "--json");
  assert.equal(json.status, 0, json.stderr);
  const parsed = JSON.parse(json.stdout);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.modules, 2);
  assert.deepEqual(parsed.errors, []);
});

test("duplicate module ids fail", (t) => {
  const root = makeRoot(t);
  const manifest = validManifest();
  manifest.modules.push({ ...manifest.modules[0], displayName: "Dirgha Copy" });
  const result = assertValid(manifest, root);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /duplicate id/);
});

test("a module without a licence fails", (t) => {
  const root = makeRoot(t);
  const manifest = validManifest();
  delete manifest.modules[1].license;
  const result = assertValid(manifest, root);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /license is required/);
});

test("a module without a repository alias fails", (t) => {
  const root = makeRoot(t);
  const manifest = validManifest();
  delete manifest.modules[1].repoAlias;
  const result = assertValid(manifest, root);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /repoAlias is required/);
});

test("a recorded version without a source fails, and null version with a source fails", (t) => {
  const root = makeRoot(t);
  const missingSource = validManifest();
  missingSource.modules[0].source = null;
  let result = assertValid(missingSource, root);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /requires a non-empty source/);

  const inventedSource = validManifest();
  inventedSource.modules[1].source = "package.json";
  result = assertValid(inventedSource, root);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /must have source null/);
});

test("display names must lead with Dirgha (no new brands)", (t) => {
  const root = makeRoot(t);
  const manifest = validManifest();
  manifest.modules[1].displayName = "Acme Witness";
  const result = assertValid(manifest, root);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /must start with "Dirgha"/);
});

test("non-permissive licences fail", (t) => {
  const root = makeRoot(t);
  const manifest = validManifest();
  manifest.modules[1].license = "GPL-3.0-only";
  const result = assertValid(manifest, root);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /not an allowed permissive licence/);
});

test("known version drift against package.json fails", (t) => {
  const root = makeRoot(t, { pkgVersion: "9.9.9" });
  const result = assertValid(validManifest(), root);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /does not match 9\.9\.9 \(package\.json\)/);
});

test("known version drift against the compatibility manifest fails", (t) => {
  const root = makeRoot(t);
  const compatDir = path.join(root, "docs", "compatibility");
  fs.mkdirSync(compatDir, { recursive: true });
  fs.writeFileSync(
    path.join(compatDir, "manifest-2026-12-19.json"),
    JSON.stringify({ products: { lokahi: { packageVersion: "1.3.3" } } }),
  );
  const manifest = validManifest();
  manifest.modules.push({
    id: "guard",
    displayName: "Dirgha Guard (Lokahi)",
    repoAlias: "lokahi",
    role: "Policy",
    status: "bundled",
    version: "1.2.0",
    source: "compatibility manifest",
    verifiedAt: "2026-12-19",
    license: "Apache-2.0",
    install: "bundled",
    detect: { kind: "none" },
  });
  const result = assertValid(manifest, root);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /module guard: version 1\.2\.0 does not match 1\.3\.3/);
});

test("docs coverage fails when a module id is missing from docs/MODULES.md", (t) => {
  const root = makeRoot(t, { docs: true });
  const manifest = validManifest();
  const result = assertValid(manifest, root, []);
  assert.equal(result.status, 0, result.stderr);

  fs.writeFileSync(path.join(root, "docs", "MODULES.md"), "# Modules\nmodules.manifest.json\nDirgha\ndirgha\n");
  const failed = assertValid(manifest, root, []);
  assert.equal(failed.status, 1);
  assert.match(failed.stderr, /missing module id "witness"/);
});

test("the schema file is required and parsed by the gate", (t) => {
  const root = makeRoot(t, { docs: true });
  fs.rmSync(path.join(root, "design", "modules.schema.json"));
  const result = assertValid(validManifest(), root, []);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /design\/modules\.schema\.json: missing or unreadable/);
});

test("validateModulesManifest is importable and reports errors in-process", () => {
  // Compare against the repository's real version so a release bump does not
  // make this fixture stale.
  const repoVersion = JSON.parse(
    fs.readFileSync(path.join(REPO_ROOT, "package.json"), "utf8"),
  ).version;
  const { errors } = validateModulesManifest(validManifest(repoVersion), {
    root: REPO_ROOT,
    checkDocs: false,
  });
  assert.deepEqual(errors, []);
});
