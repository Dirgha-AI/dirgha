/**
 * Tests for scripts/data-room.mjs — run with:
 *   node --test scripts/data-room.test.mjs
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { createBundle, isSecretPath, verifyBundle } from "./data-room.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SCRIPT = path.join(HERE, "data-room.mjs");
const NOW = new Date("2026-12-07T10:00:00.000Z");

function sha256(buf) {
  return createHash("sha256").update(buf).digest("hex");
}

function makeFixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "data-room-test-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const src = path.join(root, "src");
  fs.mkdirSync(path.join(src, "pilots", "acme"), { recursive: true });
  fs.mkdirSync(path.join(src, "security"), { recursive: true });
  fs.mkdirSync(path.join(src, "model-cards"), { recursive: true });

  fs.writeFileSync(path.join(src, "deck.pdf"), "%PDF-1.4 fake deck\n");
  fs.writeFileSync(path.join(src, "pilots", "acme", "pilot-report.md"), "# Pilot report\n");
  fs.writeFileSync(path.join(src, "pilots", "acme", "metrics.json"), '{"accuracy":0.9}\n');
  fs.writeFileSync(path.join(src, "security", "pentest-summary.md"), "# Pentest summary\n");
  fs.writeFileSync(path.join(src, "model-cards", "model-card.md"), "# Model card\n");

  const sources = [
    { category: "deck", path: path.join(src, "deck.pdf") },
    { category: "pilots", path: path.join(src, "pilots") },
    { category: "security", path: path.join(src, "security") },
    { category: "model-cards", path: path.join(src, "model-cards") },
  ];
  return { root, src, sources, outRoot: path.join(root, "data-room") };
}

function bundleFilesRecursive(dir) {
  const out = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const abs = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...bundleFilesRecursive(abs));
    else out.push(path.relative(dir, abs).split(path.sep).join("/"));
  }
  return out.sort();
}

test("bundle creation writes versioned dirs, MANIFEST.json and INDEX.md", (t) => {
  const { src, sources, outRoot } = makeFixture(t);
  const result = createBundle({ sources, outRoot, version: "v1", now: NOW });

  assert.equal(result.version, "v1");
  assert.equal(result.bundleDir, path.join(outRoot, "v1"));
  assert.ok(fs.existsSync(result.manifestPath));
  assert.ok(fs.existsSync(result.indexPath));

  const manifest = JSON.parse(fs.readFileSync(result.manifestPath, "utf8"));
  assert.equal(manifest.schema, "dirgha.data-room.v1");
  assert.equal(manifest.version, "v1");
  assert.equal(manifest.createdAt, NOW.toISOString());
  assert.equal(manifest.stats.fileCount, 5);
  assert.equal(manifest.stats.missingCount, 0);

  const byPath = new Map(manifest.files.map((f) => [f.path, f]));
  // per-file category + source + size + SHA-256 (recomputed from the source bytes)
  assert.deepEqual(
    [...byPath.keys()].sort(),
    [
      "deck/deck.pdf",
      "model-cards/model-card.md",
      "pilots/acme/metrics.json",
      "pilots/acme/pilot-report.md",
      "security/pentest-summary.md",
    ],
  );
  const deck = byPath.get("deck/deck.pdf");
  assert.equal(deck.category, "deck");
  assert.equal(deck.source, path.join(src, "deck.pdf"));
  const deckBytes = fs.readFileSync(path.join(src, "deck.pdf"));
  assert.equal(deck.size, deckBytes.length);
  assert.equal(deck.sha256, sha256(deckBytes));
  assert.equal(byPath.get("pilots/acme/metrics.json").category, "pilots");

  // copied bytes are identical to sources
  assert.equal(
    fs.readFileSync(path.join(result.bundleDir, "pilots", "acme", "metrics.json"), "utf8"),
    '{"accuracy":0.9}\n',
  );

  const index = fs.readFileSync(result.indexPath, "utf8");
  assert.match(index, /deck\/deck\.pdf/);
  assert.match(index, /SHA-256/);
  assert.match(index, /v1/);
});

test("verification passes on a freshly created bundle", (t) => {
  const { sources, outRoot } = makeFixture(t);
  const { bundleDir } = createBundle({ sources, outRoot, version: "v1", now: NOW });
  const result = verifyBundle(bundleDir);
  assert.equal(result.ok, true, result.errors.join("; "));
  assert.equal(result.checked, 5);
  assert.equal(result.version, "v1");
});

test("verification fails on a tampered file", (t) => {
  const { sources, outRoot } = makeFixture(t);
  const { bundleDir } = createBundle({ sources, outRoot, version: "v1", now: NOW });
  const victim = path.join(bundleDir, "security", "pentest-summary.md");
  fs.appendFileSync(victim, "tampered\n");
  const result = verifyBundle(bundleDir);
  assert.equal(result.ok, false);
  assert.ok(
    result.errors.some((e) => /size mismatch|hash mismatch/.test(e) && e.includes("security/pentest-summary.md")),
    result.errors.join("; "),
  );
});

test("verification fails on a missing bundled file", (t) => {
  const { sources, outRoot } = makeFixture(t);
  const { bundleDir } = createBundle({ sources, outRoot, version: "v1", now: NOW });
  fs.rmSync(path.join(bundleDir, "deck", "deck.pdf"));
  const result = verifyBundle(bundleDir);
  assert.equal(result.ok, false);
  assert.ok(result.errors.some((e) => e.includes("missing file: deck/deck.pdf")), result.errors.join("; "));
});

test("secret files are excluded by denylist and never copied", (t) => {
  const { src, sources, outRoot } = makeFixture(t);
  fs.writeFileSync(path.join(src, ".env"), "API_KEY=secret\n");
  fs.writeFileSync(path.join(src, "security", "server.key"), "-----BEGIN PRIVATE KEY-----\n");
  fs.writeFileSync(path.join(src, "security", "cert.pem"), "-----BEGIN CERTIFICATE-----\n");
  sources.push({ category: "security", path: path.join(src, ".env") });

  const { bundleDir, manifest } = createBundle({ sources, outRoot, version: "v1", now: NOW });

  const bundled = bundleFilesRecursive(bundleDir);
  assert.ok(!bundled.some((p) => p.endsWith(".env")), bundled.join(","));
  assert.ok(!bundled.some((p) => p.endsWith(".key")), bundled.join(","));
  assert.ok(!bundled.some((p) => p.endsWith(".pem")), bundled.join(","));

  assert.equal(manifest.stats.excludedCount, 3);
  const excludedSources = manifest.excluded.map((e) => e.source).join("\n");
  assert.match(excludedSources, /\.env$/);
  assert.match(excludedSources, /server\.key/);
  assert.match(excludedSources, /cert\.pem/);
  assert.ok(manifest.excluded.every((e) => e.reason === "secret_denylist"));

  // unit-level denylist checks
  assert.equal(isSecretPath("/x/.env"), true);
  assert.equal(isSecretPath("/x/.env.production"), true);
  assert.equal(isSecretPath("/x/id_rsa.key"), true);
  assert.equal(isSecretPath("/x/tls.pem"), true);
  assert.equal(isSecretPath("/x/deck.pdf"), false);
  assert.equal(isSecretPath("/x/env.example.md"), false);

  // and the resulting bundle still verifies clean
  assert.equal(verifyBundle(bundleDir).ok, true);
});

test("missing sources are skipped with an explicit note, not silently", (t) => {
  const { src, sources, outRoot } = makeFixture(t);
  const absent = path.join(src, "submissions", "vc-application.pdf");
  sources.push({ category: "submissions", path: absent });

  const { bundleDir, manifest, indexPath } = createBundle({ sources, outRoot, version: "v1", now: NOW });

  assert.equal(manifest.stats.missingCount, 1);
  assert.equal(manifest.missing[0].category, "submissions");
  assert.equal(manifest.missing[0].source, absent);
  assert.equal(manifest.missing[0].reason, "missing");
  assert.match(manifest.missing[0].note, /not found, skipped/);
  assert.ok(!fs.existsSync(path.join(bundleDir, "submissions")));

  const index = fs.readFileSync(indexPath, "utf8");
  assert.match(index, /Missing sources/);
  assert.match(index, /submissions/);

  assert.equal(verifyBundle(bundleDir).ok, true);
});

test("CLI creates a bundle from a config file and verifies it (exit codes)", (t) => {
  const { root, src } = makeFixture(t);
  const configPath = path.join(root, "data-room.config.json");
  fs.writeFileSync(
    configPath,
    JSON.stringify(
      {
        title: "Test data room",
        sources: [
          { category: "deck", path: path.join(src, "deck.pdf") },
          { category: "pilots", path: path.join(src, "pilots") },
          { category: "submissions", path: path.join(src, "does-not-exist.pdf") },
        ],
      },
      null,
      2,
    ),
  );
  const outRoot = path.join(root, "bundles");

  const created = spawnSync(process.execPath, [SCRIPT, "create", "--config", configPath, "--out", outRoot, "--version", "v9"], {
    encoding: "utf8",
  });
  assert.equal(created.status, 0, created.stderr);
  assert.match(created.stdout, /MISSING:/);
  const bundleDir = path.join(outRoot, "v9");
  assert.ok(fs.existsSync(path.join(bundleDir, "MANIFEST.json")));

  const verified = spawnSync(process.execPath, [SCRIPT, "verify", bundleDir], { encoding: "utf8" });
  assert.equal(verified.status, 0, verified.stderr);
  assert.match(verified.stdout, /^OK /);

  fs.appendFileSync(path.join(bundleDir, "deck", "deck.pdf"), "x");
  const tampered = spawnSync(process.execPath, [SCRIPT, "verify", bundleDir], { encoding: "utf8" });
  assert.equal(tampered.status, 1);
  assert.match(tampered.stderr, /FAIL/);
});

test("refuses to overwrite an existing bundle version", (t) => {
  const { sources, outRoot } = makeFixture(t);
  createBundle({ sources, outRoot, version: "v1", now: NOW });
  assert.throws(() => createBundle({ sources, outRoot, version: "v1", now: NOW }), /already exists/);
});
