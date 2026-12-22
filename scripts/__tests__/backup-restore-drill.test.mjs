/**
 * Integration tests for the end-to-end backup/restore drill.
 *
 * The happy path runs the whole drill: real schema seed, real backup bundle,
 * real restore, real control-plane server process on an ephemeral port,
 * /api/v1/health, and a restored workspace + evidence row read back through
 * the API. The failure paths inject a short startup timeout, a fake server
 * entrypoint or a database the server cannot migrate, so they stay fast and
 * deterministic (no long sleeps, no network beyond 127.0.0.1).
 *
 * See docs/operations/BACKUP-RESTORE-DRILL.md for the operator runbook.
 */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import { drill } from "../backup-restore-drill.mjs";

function tempRoot(t) {
  const root = mkdtempSync(join(tmpdir(), "dirgha-drill-test-"));
  t.after(() => {
    try {
      rmSync(root, { recursive: true, force: true });
    } catch {
      // best-effort cleanup
    }
  });
  return root;
}

/**
 * A database with only the five tables the backup script requires, in the
 * drill's pre-service shape. Not a service schema on purpose: it lets the
 * failure tests control exactly where the drill stops.
 */
function createMinimalControlPlaneDb(path, { userVersion }) {
  const db = new DatabaseSync(path);
  try {
    db.exec(`
      CREATE TABLE users (
        id TEXT PRIMARY KEY,
        email TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE TABLE workspaces (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE TABLE workspace_keys (
        workspace_id TEXT NOT NULL,
        public_key_pem TEXT NOT NULL,
        private_key_ciphertext TEXT,
        key_fingerprint TEXT NOT NULL,
        created_at TEXT NOT NULL,
        PRIMARY KEY (workspace_id, key_fingerprint)
      );
      CREATE TABLE policies (
        id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL,
        status TEXT NOT NULL,
        signer_fingerprint TEXT,
        manifest_json TEXT NOT NULL,
        signed_manifest_json TEXT,
        created_at TEXT NOT NULL,
        signed_at TEXT
      );
      CREATE TABLE evidence_bundles (
        id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL,
        bundle_json TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      PRAGMA user_version = ${userVersion};
    `);
  } finally {
    db.close();
  }
}

test("drill starts the restored service, serves health and a restored workspace/evidence row", async (t) => {
  const root = tempRoot(t);
  const scratchRoot = join(root, "scratch");
  mkdirSync(scratchRoot);

  const summary = await drill({ scratchRoot });

  assert.equal(summary.status, "pass", JSON.stringify(summary, null, 2));
  assert.equal(summary.service.started, true);
  assert.equal(summary.service.healthy, true);
  assert.equal(summary.service.healthStatus, 200);
  assert.equal(summary.service.health.status, "ok");
  assert.equal(summary.service.health.checks.database, "ok");
  assert.equal(summary.service.stopped, true);
  assert.equal(summary.restoredState.checked, true);
  assert.deepEqual(summary.restoredState.workspace, {
    id: "wsp_drill1",
    name: "Drill workspace",
    servedByApi: true,
  });
  assert.equal(summary.restoredState.evidence.checked, true);
  assert.equal(summary.restoredState.evidence.servedByApi, true);
  assert.equal(summary.restoredState.evidence.documentMatchesRestoredRow, true);
  assert.equal(summary.restoredState.evidence.cryptographicallyVerified, true);
  assert.equal(summary.restoredState.evidence.verification.ok, true);
  assert.equal(summary.restoredState.evidence.verification.verified, 1);
  assert.equal(summary.restoredState.evidence.verification.receiptCount, 1);
  assert.deepEqual(summary.restoredState.evidence.verification.errors, []);
  assert.match(summary.restoredState.evidence.trustedKeyFingerprint, /^key:sha256:[a-f0-9]{64}$/);
  assert.equal(
    summary.restoredState.evidence.trustedKeyFingerprint,
    summary.seeded.workspaceKeyFingerprint,
    "the verifier must use the restored workspace key",
  );
  assert.equal(summary.restoredState.evidence.keyCiphertextDecryptable, true);
  assert.equal(summary.checks.restoredKeyDecryptable, true);
  assert.equal(summary.restoredKey.fingerprintMatch, true);
  // Negative proof from the drill itself: one flipped decision keeps the
  // receipt structurally valid but breaks the signature, so the live verifier
  // must reject it.
  assert.equal(summary.restoredState.evidence.tamperedEvidenceRejected, true);
  assert.equal(summary.restoredState.evidence.tamper.ok, false);
  assert.ok(
    JSON.stringify(summary.restoredState.evidence.tamper.errors).includes("signature verification failed"),
    "tamper rejection must come from signature verification",
  );
  const summaryJson = JSON.stringify(summary);
  assert.ok(!summaryJson.includes("PRIVATE KEY"), "summary must never contain private key material");
  assert.ok(!summaryJson.includes("drill-public-key-pem"), "summary must not carry the old sentinel key");
  assert.equal(summary.scratch.cleaned, true);
  assert.deepEqual(readdirSync(scratchRoot), [], "scratch directories must be removed");
  for (const key of ["backupMs", "restoreMs", "startupToHealthyMs", "totalMs"]) {
    assert.ok(Number.isInteger(summary.durations[key]) && summary.durations[key] >= 0, `${key} must be measured`);
  }
  assert.ok(summary.rtoMs >= summary.durations.startupToHealthyMs, "RTO covers restore start to healthy");
});

test("drill fails closed when the restored service never becomes healthy, and kills it", async (t) => {
  const root = tempRoot(t);
  const scratchRoot = join(root, "scratch");
  mkdirSync(scratchRoot);
  const database = join(root, "source.db");
  createMinimalControlPlaneDb(database, { userVersion: 999 });
  const serverEntry = join(root, "never-healthy.mjs");
  writeFileSync(
    serverEntry,
    [
      'process.on("SIGTERM", () => { /* deliberately ignored: the drill must SIGKILL */ });',
      "setInterval(() => {}, 1000);",
      "",
    ].join("\n"),
  );

  const summary = await drill({
    db: database,
    scratchRoot,
    serverEntry,
    startupTimeoutMs: 300,
    pollIntervalMs: 50,
    shutdownTimeoutMs: 300,
  });

  assert.equal(summary.status, "fail");
  assert.equal(summary.stage, "health");
  assert.match(summary.error, /did not become healthy within 300ms/);
  assert.equal(summary.service.started, true);
  assert.equal(summary.service.healthy, false);
  assert.equal(summary.service.stopped, true);
  assert.equal(summary.scratch.cleaned, true);
  assert.deepEqual(readdirSync(scratchRoot), [], "scratch directories must be removed on failure");
});

test("drill fails closed on an invalid health response", async (t) => {
  const root = tempRoot(t);
  const scratchRoot = join(root, "scratch");
  mkdirSync(scratchRoot);
  const database = join(root, "source.db");
  createMinimalControlPlaneDb(database, { userVersion: 999 });
  const serverEntry = join(root, "bad-health.mjs");
  writeFileSync(
    serverEntry,
    [
      'import { createServer } from "node:http";',
      'createServer((_req, res) => { res.writeHead(200, { "content-type": "application/json" }); res.end("not json"); })',
      '  .listen(Number(process.env.PORT), "127.0.0.1");',
      "",
    ].join("\n"),
  );

  const summary = await drill({ db: database, scratchRoot, serverEntry, startupTimeoutMs: 5_000, pollIntervalMs: 50 });

  assert.equal(summary.status, "fail");
  assert.equal(summary.stage, "health");
  assert.match(summary.error, /invalid JSON/);
  assert.equal(summary.service.stopped, true);
  assert.equal(summary.scratch.cleaned, true);
  assert.deepEqual(readdirSync(scratchRoot), []);
});

test("drill fails closed when the restored database cannot start the service", async (t) => {
  const root = tempRoot(t);
  const scratchRoot = join(root, "scratch");
  mkdirSync(scratchRoot);
  const database = join(root, "broken.db");
  // The five backup-required tables exist, but user_version 0 makes the server
  // replay migration 1 (CREATE TABLE users), which fails on the existing table.
  createMinimalControlPlaneDb(database, { userVersion: 0 });

  // Importing the whole control plane takes seconds on a loaded machine, so
  // the bound is generous; the point is that the server *exits* on the broken
  // schema instead of ever becoming healthy.
  const summary = await drill({ db: database, scratchRoot, startupTimeoutMs: 60_000, pollIntervalMs: 50 });

  assert.equal(summary.status, "fail");
  assert.equal(summary.stage, "health");
  assert.match(summary.error, /exited before becoming healthy/);
  assert.equal(summary.service.healthy, false);
  assert.equal(summary.service.stopped, true);
  assert.equal(summary.scratch.cleaned, true);
  assert.deepEqual(readdirSync(scratchRoot), []);
});

test("drill rejects a bad --startup-timeout-ms value before running anything", async () => {
  const { main } = await import("../backup-restore-drill.mjs");
  assert.equal(await main(["--startup-timeout-ms", "0"]), 2);
  assert.equal(await main(["--startup-timeout-ms", "soon"]), 2);
  assert.equal(await main(["--unknown"]), 2);
});
