/**
 * Integration tests for the control-plane backup/restore lane.
 *
 * Uses the real schema initializer from packages/control-plane/src/db/schema.ts
 * (migrate + MIGRATIONS), exercises scripts/backup-control-plane.mjs (createBackup)
 * and scripts/restore-control-plane.mjs (restoreBackup, verifyBackupBundle), and
 * verifies restored evidence bundles with the repo verifier
 * packages/control-plane/src/evidence/verify.ts. No network, no real secrets:
 * the master key is a test-only sentinel.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createPrivateKey, sign as cryptoSign } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { createBackup } from "../backup-control-plane.mjs";
import { restoreBackup, verifyBackupBundle } from "../restore-control-plane.mjs";
import { migrate } from "../../packages/control-plane/src/db/schema.ts";
import { canonicalizeJcs, generateEd25519Keypair, sha256Hex, signManifest } from "../../packages/control-plane/src/lib/crypto.ts";
import { verifyEvidenceBundle } from "../../packages/control-plane/src/evidence/verify.ts";

const NOW = "2026-12-10T12:00:00.000Z";
const MASTER_KEY_SENTINEL = "SENTINEL-MASTER-KEY-DO-NOT-LEAK-7f3a9c1e";

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, "../..");
const BUNDLE_FILES = ["SHA256SUMS", "config.metadata.json", "dirgha.db", "manifest.json"];

function tempRoot(t) {
  const root = mkdtempSync(join(tmpdir(), "dirgha-backup-test-"));
  t.after(() => {
    try {
      rmSync(root, { recursive: true, force: true });
    } catch {
      // best-effort cleanup
    }
  });
  return root;
}

function buildSignedBundle(keys) {
  const unsigned = {
    schema: "dirgha.decision-receipt/1",
    actionId: "action-backup-test-1",
    actionDigest: `sha256:${"a".repeat(64)}`,
    decision: "ALLOW",
    reasonCode: "backup_test_allow",
    policy: { pack: "test/1", mode: "enforce" },
    approvals: [],
    obligations: [],
    evidenceRefs: [],
    outcomeRef: null,
    issuedAt: NOW,
    issuer: `key:sha256:${keys.keyFingerprintSha256}`,
  };
  const signature = cryptoSign(
    null,
    Buffer.from(canonicalizeJcs(unsigned), "utf8"),
    createPrivateKey(keys.privateKeyPem),
  ).toString("base64url");
  return {
    schema: "dirgha.evidence-bundle/1",
    bundleId: "bundle-backup-test-1",
    createdAt: NOW,
    scope: null,
    limitations: [],
    receipts: [{ ...unsigned, signature: { alg: "Ed25519", kid: "backup-test-key", value: signature } }],
  };
}

function seedSourceDatabase(dbPath) {
  const db = new DatabaseSync(dbPath);
  try {
    migrate(db);
    const keys = generateEd25519Keypair();
    const bundle = buildSignedBundle(keys);
    const bundleJson = canonicalizeJcs(bundle);
    const bundleDigest = sha256Hex(bundleJson);
    const policyUnsigned = { name: "backup-test-policy", statements: [{ effect: "allow", action: "write" }] };
    const signed = signManifest(policyUnsigned, keys.privateKeyPem);

    db.prepare(
      "INSERT INTO users (id, email, name, password_hash, created_at, last_login_at) VALUES (?, ?, ?, ?, ?, NULL)",
    ).run("usr_backup1", "owner@example.test", "Owner", "fake-password-hash", NOW);
    db.prepare("INSERT INTO workspaces (id, name, slug, created_by, created_at) VALUES (?, ?, ?, ?, ?)").run(
      "wsp_backup1",
      "Original workspace",
      "orig-wsp",
      "usr_backup1",
      NOW,
    );
    db.prepare(
      "INSERT INTO workspace_keys (workspace_id, public_key_pem, private_key_ciphertext, key_fingerprint, algorithm, created_at) VALUES (?, ?, ?, ?, ?, ?)",
    ).run("wsp_backup1", keys.publicKeyPem, "v1.fake.sentinel.ciphertext", keys.keyFingerprintSha256, "ed25519", NOW);
    db.prepare(
      "INSERT INTO policies (id, workspace_id, name, starter_key, manifest_json, signed_manifest_json, status, signer_fingerprint, created_by, created_at, signed_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    ).run(
      "pol_backup1",
      "wsp_backup1",
      "backup-test-policy",
      null,
      JSON.stringify(policyUnsigned),
      JSON.stringify(signed.signedManifest),
      "signed",
      signed.signerFingerprint,
      "usr_backup1",
      NOW,
      NOW,
    );
    db.prepare(
      "INSERT INTO evidence_bundles (id, workspace_id, bundle_id, bundle_digest, receipt_count, signer_fingerprint, bundle_json, public_key_pem, verified, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)",
    ).run(
      "evb_backup1",
      "wsp_backup1",
      bundle.bundleId,
      bundleDigest,
      1,
      keys.keyFingerprintSha256,
      bundleJson,
      keys.publicKeyPem,
      "usr_backup1",
      NOW,
    );
    return { keys, bundle, bundleJson, bundleDigest };
  } finally {
    db.close();
  }
}

function makeSource(t, { masterKey } = {}) {
  const root = tempRoot(t);
  const dataDir = join(root, "data");
  mkdirSync(dataDir, { recursive: true });
  const dbPath = join(dataDir, "dirgha.db");
  const seeded = seedSourceDatabase(dbPath);
  const env = {
    NODE_ENV: "test",
    PORT: "4100",
    ...(masterKey ? { DIRGHA_MASTER_KEY: masterKey } : {}),
  };
  return { root, dataDir, dbPath, env, ...seeded };
}

function readDb(dbPath, fn) {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    return fn(db);
  } finally {
    db.close();
  }
}

function integrityOk(dbPath) {
  return readDb(dbPath, (db) => {
    const rows = db.prepare("PRAGMA integrity_check").all();
    return rows.length === 1 && rows[0]?.integrity_check === "ok";
  });
}

test("createBackup VACUUM INTOs a consistent bundle with manifest and checksums", async (t) => {
  const { root, dataDir, env, bundleDigest } = makeSource(t, { masterKey: MASTER_KEY_SENTINEL });
  const out = join(root, "bundle");

  const { manifest } = await createBackup({ dataDir, out, env, now: new Date(NOW) });

  assert.equal(manifest.schema, "dirgha.control-plane-backup.v1");
  assert.equal(manifest.tool.consistencyMethod, "VACUUM INTO");
  assert.equal(manifest.database.integrityCheck, "ok");
  for (const table of ["users", "workspaces", "policies", "workspace_keys", "evidence_bundles"]) {
    assert.ok(manifest.database.rowCounts[table] >= 1, `rowCounts must cover ${table}`);
  }
  assert.deepEqual(readdirSync(out).sort(), BUNDLE_FILES);

  const snapshotPath = join(out, "dirgha.db");
  assert.ok(integrityOk(snapshotPath));
  const row = readDb(snapshotPath, (db) =>
    db.prepare("SELECT bundle_digest AS digest FROM evidence_bundles WHERE id = ?").get("evb_backup1"),
  );
  assert.equal(row?.digest, bundleDigest);

  const verified = await verifyBackupBundle(out);
  assert.equal(verified.manifest.database.sha256, manifest.database.sha256);
});

test("restore returns original rows after source mutation", async (t) => {
  const { root, dataDir, dbPath, env, bundleJson, bundleDigest } = makeSource(t);
  const out = join(root, "bundle");
  const { manifest } = await createBackup({ dataDir, out, env, now: new Date(NOW) });

  // Mutate the source: add a user, rename the workspace, delete the evidence row.
  {
    const db = new DatabaseSync(dbPath);
    try {
      db.prepare(
        "INSERT INTO users (id, email, name, password_hash, created_at, last_login_at) VALUES (?, ?, ?, ?, ?, NULL)",
      ).run("usr_mutant", "mutant@example.test", "Mutant", "fake", NOW);
      db.prepare("UPDATE workspaces SET name = ? WHERE id = ?").run("Mutated workspace", "wsp_backup1");
      db.prepare("DELETE FROM evidence_bundles WHERE id = ?").run("evb_backup1");
    } finally {
      db.close();
    }
  }
  assert.equal(
    readDb(dbPath, (db) => db.prepare("SELECT COUNT(*) AS n FROM evidence_bundles").get()?.n),
    0,
  );

  const target = join(root, "restored");
  const result = await restoreBackup({ bundle: out, targetDir: target });

  assert.equal(result.health, "ok");
  assert.equal(result.schemaVersion, manifest.database.schemaVersion);
  assert.ok(integrityOk(result.databasePath));
  const counts = readDb(result.databasePath, (db) => {
    const out2 = {};
    for (const table of ["users", "workspaces", "policies", "workspace_keys", "evidence_bundles"]) {
      out2[table] = Number(db.prepare(`SELECT COUNT(*) AS n FROM "${table}"`).get()?.n ?? 0);
    }
    return out2;
  });
  for (const table of Object.keys(counts)) {
    assert.equal(counts[table], manifest.database.rowCounts[table], `row count for ${table} must match backup`);
  }
  assert.equal(
    readDb(result.databasePath, (db) => db.prepare("SELECT name FROM workspaces WHERE id = ?").get("wsp_backup1")?.name),
    "Original workspace",
  );
  assert.equal(
    readDb(result.databasePath, (db) => db.prepare("SELECT id FROM users WHERE id = ?").get("usr_mutant")),
    undefined,
  );
  const restoredBundleJson = readDb(
    result.databasePath,
    (db) => db.prepare("SELECT bundle_json AS j, bundle_digest AS d FROM evidence_bundles WHERE id = ?").get("evb_backup1"),
  );
  assert.equal(restoredBundleJson?.j, bundleJson);
  assert.equal(restoredBundleJson?.d, bundleDigest);
});

test("restored evidence row still verifies with the repo verifier", async (t) => {
  const { root, dataDir, env } = makeSource(t);
  const out = join(root, "bundle");
  await createBackup({ dataDir, out, env, now: new Date(NOW) });

  const target = join(root, "restored");
  await restoreBackup({ bundle: out, targetDir: target });

  const stored = readDb(
    join(target, "dirgha.db"),
    (db) => db.prepare("SELECT bundle_json AS j, public_key_pem AS pem FROM evidence_bundles WHERE id = ?").get("evb_backup1"),
  );
  assert.ok(stored);
  const bundle = JSON.parse(stored.j);
  const verification = verifyEvidenceBundle(bundle, stored.pem);
  assert.equal(verification.ok, true);
  assert.equal(verification.verified, 1);
  assert.deepEqual(verification.errors, []);
});

test("tampered bundle bytes are rejected before touching the target", async (t) => {
  const { root, dataDir, env } = makeSource(t);
  const out = join(root, "bundle");
  await createBackup({ dataDir, out, env, now: new Date(NOW) });

  const snapshotPath = join(out, "dirgha.db");
  const bytes = readFileSync(snapshotPath);
  assert.ok(bytes.length > 1024);
  bytes[Math.floor(bytes.length / 2)] ^= 0xff;
  writeFileSync(snapshotPath, bytes);

  const target = join(root, "restored");
  await assert.rejects(
    () => restoreBackup({ bundle: out, targetDir: target }),
    /SHA256 mismatch|Size mismatch/i,
  );
  assert.equal(existsSync(target), false, "rejected restore must not create the target");
});

test("tampered evidence bundle fails repo verification", async (t) => {
  const { bundle, keys } = makeSource(t);
  const tampered = JSON.parse(JSON.stringify(bundle));
  tampered.receipts[0].decision = "DENY";
  const verification = verifyEvidenceBundle(tampered, keys.publicKeyPem);
  assert.equal(verification.ok, false);
  assert.ok(verification.errors.length > 0);
});

test("non-empty target refused without force; force preserves unrelated files", async (t) => {
  const { root, dataDir, env } = makeSource(t);
  const out = join(root, "bundle");
  await createBackup({ dataDir, out, env, now: new Date(NOW) });

  const target = join(root, "restored");
  mkdirSync(target, { recursive: true });
  writeFileSync(join(target, "keep.txt"), "do not delete\n", "utf8");

  await assert.rejects(
    () => restoreBackup({ bundle: out, targetDir: target, force: false }),
    /non-empty/i,
  );
  assert.equal(readFileSync(join(target, "keep.txt"), "utf8"), "do not delete\n");
  assert.equal(existsSync(join(target, "dirgha.db")), false, "refused restore must not install the database");

  const result = await restoreBackup({ bundle: out, targetDir: target, force: true });
  assert.equal(result.health, "ok");
  assert.equal(readFileSync(join(target, "keep.txt"), "utf8"), "do not delete\n", "force must preserve unrelated files");
  assert.ok(existsSync(join(target, "dirgha.db")));
  assert.ok(existsSync(join(target, "config.metadata.json")));
  assert.ok(integrityOk(join(target, "dirgha.db")));
});

test("master key is never bundled or printed", async (t) => {
  const { root, dataDir } = makeSource(t, { masterKey: MASTER_KEY_SENTINEL });
  const env = { NODE_ENV: "test", PORT: "4100", DIRGHA_MASTER_KEY: MASTER_KEY_SENTINEL };
  const out = join(root, "bundle");
  const { manifest } = await createBackup({ dataDir, out, env, now: new Date(NOW) });

  assert.equal(manifest.masterKey.bundled, false);
  assert.equal(manifest.masterKey.present, true);
  assert.equal(manifest["key-required"], true, "encrypted workspace_keys require the master key after restore");
  assert.ok(manifest.encryptedValues > 0);

  for (const name of ["manifest.json", "config.metadata.json", "SHA256SUMS"]) {
    const text = readFileSync(join(out, name), "utf8");
    assert.ok(!text.includes(MASTER_KEY_SENTINEL), `${name} must not contain the master key`);
  }
  const dbBytes = readFileSync(join(out, "dirgha.db"));
  assert.ok(!dbBytes.includes(Buffer.from(MASTER_KEY_SENTINEL, "utf8")), "snapshot must not contain the master key");
  const config = JSON.parse(readFileSync(join(out, "config.metadata.json"), "utf8"));
  assert.equal(config.credentialPresence.DIRGHA_MASTER_KEY, true);
  assert.equal(manifest.database.rowCounts.workspace_keys, 1);

  const cleanEnv = { ...process.env, DIRGHA_MASTER_KEY: MASTER_KEY_SENTINEL };
  delete cleanEnv.DIRGHA_DB_PATH;
  const cliOut = join(root, "bundle-cli");
  const backupCli = spawnSync(
    process.execPath,
    [join(REPO_ROOT, "scripts", "backup-control-plane.mjs"), "--data-dir", dataDir, "--out", cliOut],
    { env: cleanEnv, encoding: "utf8" },
  );
  assert.equal(backupCli.status, 0, backupCli.stderr);
  assert.ok(!(backupCli.stdout + backupCli.stderr).includes(MASTER_KEY_SENTINEL), "backup CLI must not print the key");

  const cliTarget = join(root, "restored-cli");
  const restoreCli = spawnSync(
    process.execPath,
    [join(REPO_ROOT, "scripts", "restore-control-plane.mjs"), "--bundle", cliOut, "--target-dir", cliTarget],
    { env: cleanEnv, encoding: "utf8" },
  );
  assert.equal(restoreCli.status, 0, restoreCli.stderr);
  assert.ok(!(restoreCli.stdout + restoreCli.stderr).includes(MASTER_KEY_SENTINEL), "restore CLI must not print the key");
  assert.ok(integrityOk(join(cliTarget, "dirgha.db")));
});
