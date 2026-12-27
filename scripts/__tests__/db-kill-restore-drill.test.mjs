/**
 * Tests for scripts/db-kill-restore-drill.mjs — the real-database kill and
 * restore drill that measures RTO and RPO on one host.
 *
 * The happy path runs the whole drill with a small seeded database: real
 * schema, real server, real backup, acknowledged writes, SIGKILL, host-loss
 * move, real restore, second real server, API and checksum verification.
 *
 * See docs/operations/RTO-RPO-DRILL.md.
 */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { DRILL_SCHEMA, drill, main } from "../db-kill-restore-drill.mjs";

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), "dirgha-kill-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("the kill/restore drill passes and measures RTO and RPO", async () => {
  const summary = await drill({ rows: 200, rowBytes: 128, preWrites: 2, postWrites: 3 });
  assert.equal(summary.schema, DRILL_SCHEMA);
  assert.equal(summary.status, "pass", JSON.stringify({ stage: summary.stage, error: summary.error, failed: summary.failedChecks }));
  assert.equal(summary.database.rowsSeeded, 200);
  assert.ok(summary.database.dbBytes > 0);
  assert.equal(summary.writes.preBackup, 2);
  assert.equal(summary.writes.postBackup, 3);
  assert.equal(summary.writes.preserved, 2);
  assert.equal(summary.writes.lost, 3);
  assert.ok(summary.measurements.rtoMs > 0);
  assert.ok(summary.measurements.restoreToHealthyMs > 0);
  assert.ok(summary.measurements.rpoWindowMs >= 0);
  assert.ok(summary.measurements.rpoSinceBackupMs >= 0);
  assert.ok(summary.measurements.backupMs > 0);
  assert.ok(summary.measurements.restoreMs > 0);
  for (const [name, value] of Object.entries(summary.checks)) {
    assert.equal(value, true, `check ${name} should pass`);
  }
  assert.equal(summary.scratch.cleaned, true);
});

test("a server that never becomes healthy fails the drill honestly", async (t) => {
  const dir = tempDir(t);
  const fakeServer = join(dir, "fake-server.mjs");
  writeFileSync(fakeServer, 'process.stderr.write("boom\\n"); process.exit(1);\n');
  const summary = await drill({
    rows: 100,
    rowBytes: 64,
    preWrites: 1,
    postWrites: 1,
    serverEntry: fakeServer,
    startupTimeoutMs: 2000,
  });
  assert.equal(summary.status, "fail");
  assert.equal(summary.stage, "start-initial");
  assert.match(summary.error, /exited before becoming healthy/);
  assert.equal(summary.scratch.cleaned, true);
});

test("CLI parses options, writes the summary and rejects bad input", async (t) => {
  const dir = tempDir(t);
  const out = join(dir, "kill-drill.json");
  assert.equal(await main(["--rows", "100", "--row-bytes", "64", "--pre-writes", "1", "--post-writes", "1", "--out", out, "--json"]), 0);
  const summary = JSON.parse(readFileSync(out, "utf8"));
  assert.equal(summary.status, "pass");
  assert.equal(summary.writes.lost, 1);
  assert.equal(await main(["--rows", "0"]), 2);
  assert.equal(await main(["--bogus"]), 2);
  assert.equal(await main(["--help"]), 0);
});
