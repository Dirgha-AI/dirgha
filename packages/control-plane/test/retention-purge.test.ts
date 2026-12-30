/**
 * Per-workspace TTL retention and purge engine.
 *
 * Real SQLite, real HTTP routes, a fixed clock and direct row seeds. Proves:
 * policy validation and defaults; dry-run preview deletes nothing; a purge
 * removes only rows older than the policy cutoff across traces, evidence
 * bundles, run records, scans and desktop evidence; every batch is journaled;
 * a signed deletion receipt verifies and records the restore-expiry date; a
 * legal hold blocks the purge; a restored backup copy is purged by the same
 * engine; the scheduler runs the purge automatically; and a tampered receipt
 * fails verification.
 */

import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Repository } from "../src/db/repository.ts";
import { resolveRetentionConfig } from "../src/retention/config.ts";
import { DEFAULT_WORKSPACE_RETENTION } from "../src/retention/policy.ts";
import {
  runWorkspacePurge,
  verifyDeletionReceipt,
  verifyDeletionReceiptChain,
} from "../src/retention/purge.ts";
import { startRetentionScheduler } from "../src/retention/service.ts";
import { api, startTestServer, type TestServer } from "./support.ts";
import { createWorkspace, registerUser, type AuthSession } from "./auth-helpers.ts";

const DAY = 86_400_000;
const NOW = new Date("2026-12-27T12:00:00.000Z");
const ago = (days: number): string => new Date(NOW.getTime() - days * DAY).toISOString();

interface Fixture {
  session: AuthSession;
  workspaceId: string;
}

async function fixture(server: TestServer, email: string): Promise<Fixture> {
  const session = await registerUser(server, email);
  const workspace = await createWorkspace(server, session, "Retention workspace");
  return { session, workspaceId: workspace.id };
}

function seedTenantRows(repo: Repository, workspaceId: string, userId: string, tag = "a"): void {
  const insert = (sql: string, ...args: Array<string | number | null>) => repo.db.prepare(sql).run(...args);
  for (const [suffix, createdAt] of [
    ["old", ago(400)],
    ["new", ago(10)],
  ] as const) {
    insert(
      `INSERT INTO traces (id, workspace_id, source, trace_id, entry_count, chain_head, bundle_json, public_key_pem, valid, created_by, created_at)
       VALUES (?, ?, 'cli', ?, 1, 'head', '{}', 'pem', 1, ?, ?)`,
      `trc_${tag}_${suffix}`, workspaceId, `trace-${suffix}`, userId, createdAt,
    );
    insert(
      `INSERT INTO evidence_bundles (id, workspace_id, bundle_id, bundle_digest, receipt_count, bundle_json, public_key_pem, verified, created_by, created_at)
       VALUES (?, ?, ?, ?, 1, '{}', 'pem', 1, ?, ?)`,
      `evb_${tag}_${suffix}`, workspaceId, `bundle-${tag}-${suffix}`, `digest-${tag}-${suffix}`, userId, createdAt,
    );
    insert(
      `INSERT INTO run_records (id, workspace_id, title, verdicts_json, created_by, created_at)
       VALUES (?, ?, ?, '{}', ?, ?)`,
      `run_${tag}_${suffix}`, workspaceId, `run ${suffix}`, userId, createdAt,
    );
    insert(
      `INSERT INTO scans (id, workspace_id, kind, tool, finding_count, coverage_json, states_json, evidence_json, created_by, created_at)
       VALUES (?, ?, 'sast', 'arniko', 0, '{}', '{}', '{}', ?, ?)`,
      `scn_${tag}_${suffix}`, workspaceId, userId, createdAt,
    );
    insert(
      `INSERT INTO desktop_evidence (id, workspace_id, thread_id, kind, payload_json, created_by, created_at)
       VALUES (?, ?, 'thread-1', 'checkpoint', '{}', ?, ?)`,
      `dev_${tag}_${suffix}`, workspaceId, userId, createdAt,
    );
  }
}

function countRows(repo: Repository, table: string, workspaceId: string): number {
  const row = repo.db
    .prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE workspace_id = ?`)
    .get(workspaceId) as { n: number };
  return Number(row.n);
}

async function mintWorkspaceKey(server: TestServer, session: AuthSession, workspaceId: string): Promise<void> {
  const created = await api<{ policy: { id: string } }>(server.baseUrl, "POST", "/api/v1/policies", {
    cookie: session.cookie,
    csrf: session.csrfToken,
    body: { workspaceId, name: "retention-key-policy", starterKey: "developer-safe" },
  });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const signed = await api(server.baseUrl, "POST", `/api/v1/policies/${created.body.policy.id}/sign`, {
    cookie: session.cookie,
    csrf: session.csrfToken,
  });
  assert.equal(signed.status, 200, JSON.stringify(signed.body));
}

test("retention policy defaults, validation and role checks", async () => {
  const server = await startTestServer();
  try {
    const { session, workspaceId } = await fixture(server, "retention-policy@example.test");
    const viewer = await registerUser(server, "retention-viewer@example.test");
    const added = await api(server.baseUrl, "POST", `/api/v1/workspaces/${workspaceId}/members`, {
      cookie: session.cookie,
      csrf: session.csrfToken,
      body: { email: "retention-viewer@example.test", role: "viewer" },
    });
    assert.equal(added.status, 201);

    const initial = await api<{ policy: { traceRetentionDays: number; legalHold: boolean }; defaults: unknown }>(
      server.baseUrl,
      "GET",
      `/api/v1/workspaces/${workspaceId}/retention`,
      { cookie: viewer.cookie },
    );
    assert.equal(initial.status, 200);
    assert.equal(initial.body.policy.traceRetentionDays, DEFAULT_WORKSPACE_RETENTION.traceRetentionDays);
    assert.equal(initial.body.policy.legalHold, false);
    assert.deepEqual(initial.body.defaults, DEFAULT_WORKSPACE_RETENTION);

    const viewerPut = await api(server.baseUrl, "PUT", `/api/v1/workspaces/${workspaceId}/retention`, {
      cookie: viewer.cookie,
      csrf: viewer.csrfToken,
      body: { traceRetentionDays: 30 },
    });
    assert.equal(viewerPut.status, 403);

    for (const bad of [
      { traceRetentionDays: -1 },
      { traceRetentionDays: 1.5 },
      { traceRetentionDays: "30" },
      { backupRetentionDays: 0 },
      { evidenceRetentionDays: 99999 },
    ]) {
      const rejected = await api(server.baseUrl, "PUT", `/api/v1/workspaces/${workspaceId}/retention`, {
        cookie: session.cookie,
        csrf: session.csrfToken,
        body: bad,
      });
      assert.equal(rejected.status, 400, `expected 400 for ${JSON.stringify(bad)}`);
    }

    const updated = await api<{ policy: { traceRetentionDays: number; runRetentionDays: number; backupRetentionDays: number; evidenceRetentionDays: number } }>(
      server.baseUrl,
      "PUT",
      `/api/v1/workspaces/${workspaceId}/retention`,
      {
        cookie: session.cookie,
        csrf: session.csrfToken,
        body: { traceRetentionDays: 30, runRetentionDays: 0, backupRetentionDays: 14 },
      },
    );
    assert.equal(updated.status, 200, JSON.stringify(updated.body));
    assert.equal(updated.body.policy.traceRetentionDays, 30);
    assert.equal(updated.body.policy.runRetentionDays, 0);
    assert.equal(updated.body.policy.backupRetentionDays, 14);
    // Unspecified fields keep their previous/default values.
    assert.equal(updated.body.policy.evidenceRetentionDays, DEFAULT_WORKSPACE_RETENTION.evidenceRetentionDays);
  } finally {
    await server.close();
  }
});

test("automated purge deletes only expired tenant rows, journals every batch and writes a verifiable receipt", async () => {
  const server = await startTestServer();
  try {
    const { session, workspaceId } = await fixture(server, "retention-purge@example.test");
    await mintWorkspaceKey(server, session, workspaceId);
    seedTenantRows(server.repo, workspaceId, session.user.id);

    const policy = await api(server.baseUrl, "PUT", `/api/v1/workspaces/${workspaceId}/retention`, {
      cookie: session.cookie,
      csrf: session.csrfToken,
      body: {
        traceRetentionDays: 30,
        evidenceRetentionDays: 30,
        runRetentionDays: 30,
        scanRetentionDays: 30,
        desktopRetentionDays: 30,
        backupRetentionDays: 35,
      },
    });
    assert.equal(policy.status, 200, JSON.stringify(policy.body));

    // Preview counts the five old rows and deletes nothing.
    const preview = await api<{ preview: { counts: Record<string, number>; totalEligible: number } }>(
      server.baseUrl,
      "POST",
      `/api/v1/workspaces/${workspaceId}/retention/preview`,
      { cookie: session.cookie, csrf: session.csrfToken },
    );
    assert.equal(preview.status, 200);
    assert.equal(preview.body.preview.totalEligible, 5);
    assert.equal(preview.body.preview.counts.traces, 1);
    assert.equal(preview.body.preview.counts.evidence_bundles, 1);
    assert.equal(preview.body.preview.counts.run_records, 1);
    assert.equal(preview.body.preview.counts.scans, 1);
    assert.equal(preview.body.preview.counts.desktop_evidence, 1);
    assert.equal(countRows(server.repo, "traces", workspaceId), 2);

    // Dry run deletes nothing and writes no receipt.
    const dryRun = await api<{ dryRun: boolean; receipt: null }>(
      server.baseUrl,
      "POST",
      `/api/v1/workspaces/${workspaceId}/retention/purge`,
      { cookie: session.cookie, csrf: session.csrfToken, body: { dryRun: true } },
    );
    assert.equal(dryRun.status, 200);
    assert.equal(dryRun.body.dryRun, true);
    assert.equal(dryRun.body.receipt, null);
    assert.equal(countRows(server.repo, "traces", workspaceId), 2);
    assert.equal(server.repo.listDeletionReceipts(workspaceId).length, 0);

    // Real purge.
    const purged = await api<{
      receipt: {
        id: string;
        totalDeleted: number;
        deletedByTable: Record<string, number>;
        digest: string;
        signature: string | null;
        signatureStatus: string;
        restoreExpiryAt: string;
        purgedAt: string;
        source: string;
      };
      verification: { valid: boolean; digestValid: boolean; signatureValid: boolean; keyStatus: string };
    }>(server.baseUrl, "POST", `/api/v1/workspaces/${workspaceId}/retention/purge`, {
      cookie: session.cookie,
      csrf: session.csrfToken,
      body: {},
    });
    assert.equal(purged.status, 200, JSON.stringify(purged.body));
    assert.equal(purged.body.receipt.totalDeleted, 5);
    assert.deepEqual(purged.body.receipt.deletedByTable, {
      traces: 1,
      evidence_bundles: 1,
      run_records: 1,
      scans: 1,
      desktop_evidence: 1,
    });
    assert.equal(purged.body.receipt.signatureStatus, "signed");
    assert.ok(purged.body.receipt.signature);
    assert.equal(purged.body.verification.valid, true);
    assert.equal(purged.body.verification.digestValid, true);
    assert.equal(purged.body.verification.signatureValid, true);
    assert.equal(purged.body.verification.keyStatus, "active");
    assert.equal(
      Date.parse(purged.body.receipt.restoreExpiryAt) - Date.parse(purged.body.receipt.purgedAt),
      35 * DAY,
    );

    // Old rows are gone; the young rows survive in every table.
    for (const table of ["traces", "evidence_bundles", "run_records", "scans", "desktop_evidence"]) {
      assert.equal(countRows(server.repo, table, workspaceId), 1, `${table} should keep only the young row`);
    }
    assert.equal(
      Number((server.repo.db.prepare("SELECT COUNT(*) AS n FROM traces WHERE id = 'trc_a_new'").get() as { n: number }).n),
      1,
    );
    assert.equal(
      Number((server.repo.db.prepare("SELECT COUNT(*) AS n FROM traces WHERE id = 'trc_a_old'").get() as { n: number }).n),
      0,
    );

    // Every deleted table was journaled under its cutoff.
    const journal = server.repo.listRetentionJournal(20);
    const journalTables = new Set(journal.map((row) => row.table));
    for (const table of ["traces", "evidence_bundles", "run_records", "scans", "desktop_evidence"]) {
      assert.ok(journalTables.has(table), `retention_journal has no row for ${table}`);
    }

    // The purge emitted a workspace event for SIEM/audit consumers.
    const events = server.repo.listEvents(workspaceId, 50);
    assert.ok(events.some((event) => event.type === "retention.purged"));

    // The evidence view lists the receipt and verifies it again.
    const listed = await api<{ receipts: Array<{ receipt: { id: string }; verification: { valid: boolean } }> }>(
      server.baseUrl,
      "GET",
      `/api/v1/workspaces/${workspaceId}/retention/receipts`,
      { cookie: session.cookie },
    );
    assert.equal(listed.status, 200);
    assert.equal(listed.body.receipts.length, 1);
    assert.equal(listed.body.receipts[0]?.receipt.id, purged.body.receipt.id);
    assert.equal(listed.body.receipts[0]?.verification.valid, true);

    const one = await api<{ receipt: { id: string }; verification: { valid: boolean } }>(
      server.baseUrl,
      "GET",
      `/api/v1/workspaces/${workspaceId}/retention/receipts/${purged.body.receipt.id}`,
      { cookie: session.cookie },
    );
    assert.equal(one.status, 200);
    assert.equal(one.body.verification.valid, true);

    // A tampered receipt fails verification.
    server.repo.db
      .prepare("UPDATE deletion_receipts SET deleted_json = ? WHERE id = ?")
      .run(JSON.stringify({ traces: 99 }), purged.body.receipt.id);
    const tampered = await api<{ verification: { valid: boolean; reason: string } }>(
      server.baseUrl,
      "GET",
      `/api/v1/workspaces/${workspaceId}/retention/receipts/${purged.body.receipt.id}`,
      { cookie: session.cookie },
    );
    assert.equal(tampered.body.verification.valid, false);
    assert.equal(tampered.body.verification.reason, "digest_mismatch");
  } finally {
    await server.close();
  }
});

test("a legal hold blocks the purge until it is lifted", async () => {
  const server = await startTestServer();
  try {
    const { session, workspaceId } = await fixture(server, "retention-hold@example.test");
    seedTenantRows(server.repo, workspaceId, session.user.id);
    await api(server.baseUrl, "PUT", `/api/v1/workspaces/${workspaceId}/retention`, {
      cookie: session.cookie,
      csrf: session.csrfToken,
      body: { traceRetentionDays: 30, evidenceRetentionDays: 30, runRetentionDays: 30, scanRetentionDays: 30, desktopRetentionDays: 30 },
    });

    const noReason = await api(server.baseUrl, "POST", `/api/v1/workspaces/${workspaceId}/retention/legal-hold`, {
      cookie: session.cookie,
      csrf: session.csrfToken,
      body: { active: true },
    });
    assert.equal(noReason.status, 400);

    const hold = await api<{ policy: { legalHold: boolean; legalHoldReason: string } }>(
      server.baseUrl,
      "POST",
      `/api/v1/workspaces/${workspaceId}/retention/legal-hold`,
      { cookie: session.cookie, csrf: session.csrfToken, body: { active: true, reason: "litigation hold 2026-12" } },
    );
    assert.equal(hold.status, 200);
    assert.equal(hold.body.policy.legalHold, true);
    assert.equal(hold.body.policy.legalHoldReason, "litigation hold 2026-12");

    const blocked = await api<{ error: { code: string } }>(
      server.baseUrl,
      "POST",
      `/api/v1/workspaces/${workspaceId}/retention/purge`,
      { cookie: session.cookie, csrf: session.csrfToken, body: {} },
    );
    assert.equal(blocked.status, 409);
    assert.equal(blocked.body.error.code, "legal_hold_active");
    assert.equal(countRows(server.repo, "traces", workspaceId), 2);
    assert.equal(server.repo.listDeletionReceipts(workspaceId).length, 0);

    const preview = await api<{ preview: { legalHold: boolean; totalEligible: number } }>(
      server.baseUrl,
      "POST",
      `/api/v1/workspaces/${workspaceId}/retention/preview`,
      { cookie: session.cookie, csrf: session.csrfToken },
    );
    assert.equal(preview.body.preview.legalHold, true);
    assert.equal(preview.body.preview.totalEligible, 5);

    const lifted = await api<{ policy: { legalHold: boolean } }>(
      server.baseUrl,
      "POST",
      `/api/v1/workspaces/${workspaceId}/retention/legal-hold`,
      { cookie: session.cookie, csrf: session.csrfToken, body: { active: false } },
    );
    assert.equal(lifted.status, 200);
    assert.equal(lifted.body.policy.legalHold, false);

    const purged = await api<{ receipt: { totalDeleted: number } }>(
      server.baseUrl,
      "POST",
      `/api/v1/workspaces/${workspaceId}/retention/purge`,
      { cookie: session.cookie, csrf: session.csrfToken, body: {} },
    );
    assert.equal(purged.status, 200);
    assert.equal(purged.body.receipt.totalDeleted, 5);
  } finally {
    await server.close();
  }
});

test("a restored backup copy is purged by the same engine and records its own receipt", async () => {
  const server = await startTestServer();
  const dir = mkdtempSync(join(tmpdir(), "dirgha-cp-restore-"));
  try {
    const { session, workspaceId } = await fixture(server, "retention-restore@example.test");
    await mintWorkspaceKey(server, session, workspaceId);
    seedTenantRows(server.repo, workspaceId, session.user.id);
    await api(server.baseUrl, "PUT", `/api/v1/workspaces/${workspaceId}/retention`, {
      cookie: session.cookie,
      csrf: session.csrfToken,
      body: { traceRetentionDays: 30, evidenceRetentionDays: 30, runRetentionDays: 30, scanRetentionDays: 30, desktopRetentionDays: 30, backupRetentionDays: 35 },
    });

    // Snapshot the database before the purge: this is the "backup".
    const backupPath = join(dir, "restored.sqlite");
    server.repo.db.exec(`VACUUM INTO '${backupPath.replace(/'/g, "''")}'`);

    const primary = runWorkspacePurge(server.repo, server.config, workspaceId, {
      now: NOW,
      actor: "usr_admin",
      source: "primary",
    });
    assert.equal(primary.receipt?.totalDeleted, 5);
    assert.equal(primary.receipt?.source, "primary");

    // The backup still has the rows; the same engine purges it and records a
    // restored-backup receipt with its own restore-expiry date.
    const backupRepo = new Repository(backupPath);
    try {
      assert.equal(countRows(backupRepo, "traces", workspaceId), 2);
      const restored = runWorkspacePurge(backupRepo, server.config, workspaceId, {
        now: new Date(NOW.getTime() + DAY),
        actor: "system:restore-drill",
        source: "restored_backup",
      });
      assert.equal(restored.receipt?.totalDeleted, 5);
      assert.equal(restored.receipt?.source, "restored_backup");
      assert.equal(restored.verification?.valid, true);
      assert.equal(countRows(backupRepo, "traces", workspaceId), 1);
      assert.equal(
        Number((backupRepo.db.prepare("SELECT COUNT(*) AS n FROM traces WHERE id = 'trc_a_old'").get() as { n: number }).n),
        0,
      );
      const receipts = backupRepo.listDeletionReceipts(workspaceId);
      assert.equal(receipts.length, 1);
      assert.equal(receipts[0]?.source, "restored_backup");
      assert.equal(verifyDeletionReceipt(backupRepo, receipts[0]!).valid, true);
    } finally {
      backupRepo.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
    await server.close();
  }
});

test("the retention scheduler runs the workspace purge automatically and skips legal holds", async () => {
  const server = await startTestServer();
  try {
    const { session, workspaceId } = await fixture(server, "retention-scheduler@example.test");
    const held = await fixture(server, "retention-scheduler-held@example.test");
    seedTenantRows(server.repo, workspaceId, session.user.id);
    seedTenantRows(server.repo, held.workspaceId, held.session.user.id, "b");
    for (const id of [workspaceId, held.workspaceId]) {
      await api(server.baseUrl, "PUT", `/api/v1/workspaces/${id}/retention`, {
        cookie: session.cookie,
        csrf: session.csrfToken,
        body: { traceRetentionDays: 30, evidenceRetentionDays: 30, runRetentionDays: 30, scanRetentionDays: 30, desktopRetentionDays: 30 },
      });
    }
    await api(server.baseUrl, "POST", `/api/v1/workspaces/${held.workspaceId}/retention/legal-hold`, {
      cookie: held.session.cookie,
      csrf: held.session.csrfToken,
      body: { active: true, reason: "hold" },
    });

    const scheduler = startRetentionScheduler({
      repo: server.repo,
      config: {
        retention: { ...resolveRetentionConfig(), intervalMs: 3_600_000 },
        masterKey: server.config.masterKey,
      },
    });
    assert.ok(scheduler);
    scheduler?.stop();

    // The startup tick ran synchronously: the unheld workspace was purged, the
    // held one was left untouched.
    assert.equal(countRows(server.repo, "traces", workspaceId), 1);
    const receipts = server.repo.listDeletionReceipts(workspaceId);
    assert.equal(receipts.length, 1);
    assert.equal(receipts[0]?.purgedBy, "system:scheduler");
    assert.equal(countRows(server.repo, "traces", held.workspaceId), 2);
    assert.equal(server.repo.listDeletionReceipts(held.workspaceId).length, 0);
  } finally {
    await server.close();
  }
});

test("ambiguous purge input is refused instead of running a real purge", async () => {
  const server = await startTestServer();
  try {
    const { session, workspaceId } = await fixture(server, "retention-validate@example.test");
    seedTenantRows(server.repo, workspaceId, session.user.id);
    await api(server.baseUrl, "PUT", `/api/v1/workspaces/${workspaceId}/retention`, {
      cookie: session.cookie,
      csrf: session.csrfToken,
      body: { traceRetentionDays: 30, evidenceRetentionDays: 30, runRetentionDays: 30, scanRetentionDays: 30, desktopRetentionDays: 30 },
    });

    // A string "true" used to coerce to false and run a real, destructive purge.
    const stringDryRun = await api(server.baseUrl, "POST", `/api/v1/workspaces/${workspaceId}/retention/purge`, {
      cookie: session.cookie,
      csrf: session.csrfToken,
      body: { dryRun: "true" },
    });
    assert.equal(stringDryRun.status, 400);
    const badSource = await api(server.baseUrl, "POST", `/api/v1/workspaces/${workspaceId}/retention/purge`, {
      cookie: session.cookie,
      csrf: session.csrfToken,
      body: { source: "somewhere_else" },
    });
    assert.equal(badSource.status, 400);
    assert.equal(countRows(server.repo, "traces", workspaceId), 2);
    assert.equal(server.repo.listDeletionReceipts(workspaceId).length, 0);

    // A real boolean false still runs the purge.
    const real = await api<{ receipt: { totalDeleted: number } }>(
      server.baseUrl,
      "POST",
      `/api/v1/workspaces/${workspaceId}/retention/purge`,
      { cookie: session.cookie, csrf: session.csrfToken, body: { dryRun: false } },
    );
    assert.equal(real.status, 200, JSON.stringify(real.body));
    assert.equal(real.body.receipt.totalDeleted, 5);
  } finally {
    await server.close();
  }
});

test("purging run records counts and journals the cascaded shares and comments", async () => {
  const server = await startTestServer();
  try {
    const { session, workspaceId } = await fixture(server, "retention-cascade@example.test");
    await mintWorkspaceKey(server, session, workspaceId);
    seedTenantRows(server.repo, workspaceId, session.user.id);
    const insert = (sql: string, ...args: Array<string | number | null>) => server.repo.db.prepare(sql).run(...args);
    for (const [suffix, createdAt] of [["old", ago(400)], ["new", ago(10)]] as const) {
      insert(
        `INSERT INTO run_shares (id, run_id, workspace_id, token_hash, token_prefix, redact, created_by, created_at)
         VALUES (?, ?, ?, ?, 'pre', 0, ?, ?)`,
        `shr_${suffix}`, `run_a_${suffix}`, workspaceId, `hash-${suffix}`, session.user.id, createdAt,
      );
      insert(
        `INSERT INTO run_comments (id, run_id, workspace_id, target_kind, body, author_user_id, created_at)
         VALUES (?, ?, ?, 'run', 'comment', ?, ?)`,
        `cmt_${suffix}`, `run_a_${suffix}`, workspaceId, session.user.id, createdAt,
      );
    }
    await api(server.baseUrl, "PUT", `/api/v1/workspaces/${workspaceId}/retention`, {
      cookie: session.cookie,
      csrf: session.csrfToken,
      body: { traceRetentionDays: 30, evidenceRetentionDays: 30, runRetentionDays: 30, scanRetentionDays: 30, desktopRetentionDays: 30 },
    });

    const purged = await api<{ receipt: { totalDeleted: number; deletedByTable: Record<string, number> } }>(
      server.baseUrl,
      "POST",
      `/api/v1/workspaces/${workspaceId}/retention/purge`,
      { cookie: session.cookie, csrf: session.csrfToken, body: {} },
    );
    assert.equal(purged.status, 200, JSON.stringify(purged.body));
    assert.deepEqual(purged.body.receipt.deletedByTable, {
      traces: 1,
      evidence_bundles: 1,
      run_records: 1,
      run_shares: 1,
      run_comments: 1,
      scans: 1,
      desktop_evidence: 1,
    });
    assert.equal(purged.body.receipt.totalDeleted, 7);
    assert.equal(countRows(server.repo, "run_shares", workspaceId), 1);
    assert.equal(countRows(server.repo, "run_comments", workspaceId), 1);
    assert.equal(
      Number((server.repo.db.prepare("SELECT COUNT(*) AS n FROM run_shares WHERE id = 'shr_old'").get() as { n: number }).n),
      0,
    );
    const journal = server.repo.db
      .prepare("SELECT table_name, deleted FROM retention_journal WHERE table_name IN ('run_shares','run_comments') ORDER BY table_name")
      .all() as Array<{ table_name: string; deleted: number }>;
    assert.deepEqual(journal.map((row) => [row.table_name, row.deleted]), [
      ["run_comments", 1],
      ["run_shares", 1],
    ]);
  } finally {
    await server.close();
  }
});

test("a failure while writing the receipt rolls back every delete and journal row", async () => {
  const server = await startTestServer();
  try {
    const { session, workspaceId } = await fixture(server, "retention-atomic@example.test");
    seedTenantRows(server.repo, workspaceId, session.user.id);
    await api(server.baseUrl, "PUT", `/api/v1/workspaces/${workspaceId}/retention`, {
      cookie: session.cookie,
      csrf: session.csrfToken,
      body: { traceRetentionDays: 30, evidenceRetentionDays: 30, runRetentionDays: 30, scanRetentionDays: 30, desktopRetentionDays: 30 },
    });

    const original = server.repo.insertDeletionReceipt.bind(server.repo);
    (server.repo as unknown as { insertDeletionReceipt: () => never }).insertDeletionReceipt = () => {
      throw new Error("receipt write failed");
    };
    try {
      assert.throws(
        () => runWorkspacePurge(server.repo, server.config, workspaceId, { now: NOW, actor: "usr_admin" }),
        /receipt write failed/,
      );
    } finally {
      (server.repo as unknown as { insertDeletionReceipt: typeof original }).insertDeletionReceipt = original;
    }
    for (const table of ["traces", "evidence_bundles", "run_records", "scans", "desktop_evidence"]) {
      assert.equal(countRows(server.repo, table, workspaceId), 2, `${table} should be untouched after rollback`);
    }
    assert.equal(server.repo.listDeletionReceipts(workspaceId).length, 0);
    const journalCount = (
      server.repo.db.prepare("SELECT COUNT(*) AS n FROM retention_journal").get() as { n: number }
    ).n;
    assert.equal(journalCount, 0);
  } finally {
    await server.close();
  }
});

test("a purge publishes retention.purged to the live event bus as well as the event stream", async () => {
  const server = await startTestServer();
  try {
    const { session, workspaceId } = await fixture(server, "retention-publish@example.test");
    seedTenantRows(server.repo, workspaceId, session.user.id);
    await api(server.baseUrl, "PUT", `/api/v1/workspaces/${workspaceId}/retention`, {
      cookie: session.cookie,
      csrf: session.csrfToken,
      body: { traceRetentionDays: 30, evidenceRetentionDays: 30, runRetentionDays: 30, scanRetentionDays: 30, desktopRetentionDays: 30 },
    });
    const published: Array<{ type: string; workspaceId: string }> = [];
    const result = runWorkspacePurge(server.repo, server.config, workspaceId, {
      now: NOW,
      actor: "usr_admin",
      publish: (event) => published.push({ type: event.type, workspaceId: event.workspaceId }),
    });
    assert.equal(result.receipt?.totalDeleted, 5);
    assert.deepEqual(published, [{ type: "retention.purged", workspaceId }]);
    const stored = server.repo.listEvents(workspaceId, 10).filter((event) => event.type === "retention.purged");
    assert.equal(stored.length, 1);
  } finally {
    await server.close();
  }
});

test("deletion receipts form a hash chain across purges and the list route reports it", async () => {
  const server = await startTestServer();
  try {
    const { session, workspaceId } = await fixture(server, "retention-chain@example.test");
    await mintWorkspaceKey(server, session, workspaceId);
    await api(server.baseUrl, "PUT", `/api/v1/workspaces/${workspaceId}/retention`, {
      cookie: session.cookie,
      csrf: session.csrfToken,
      body: { traceRetentionDays: 30, evidenceRetentionDays: 30, runRetentionDays: 30, scanRetentionDays: 30, desktopRetentionDays: 30 },
    });

    seedTenantRows(server.repo, workspaceId, session.user.id, "a");
    const first = await api<{
      receipt: { id: string; digest: string; previousReceiptDigest: string | null };
      chain: { valid: boolean; checked: number; head: string | null };
    }>(server.baseUrl, "POST", `/api/v1/workspaces/${workspaceId}/retention/purge`, {
      cookie: session.cookie,
      csrf: session.csrfToken,
      body: {},
    });
    assert.equal(first.status, 200, JSON.stringify(first.body));
    assert.equal(first.body.receipt.previousReceiptDigest, null);
    assert.equal(first.body.chain.valid, true);
    assert.equal(first.body.chain.checked, 1);
    assert.equal(first.body.chain.head, first.body.receipt.digest);

    seedTenantRows(server.repo, workspaceId, session.user.id, "b");
    const second = await api<{
      receipt: { id: string; digest: string; previousReceiptDigest: string | null };
      chain: { valid: boolean; checked: number; head: string | null };
    }>(server.baseUrl, "POST", `/api/v1/workspaces/${workspaceId}/retention/purge`, {
      cookie: session.cookie,
      csrf: session.csrfToken,
      body: {},
    });
    assert.equal(second.status, 200, JSON.stringify(second.body));
    assert.equal(second.body.receipt.previousReceiptDigest, first.body.receipt.digest);
    assert.equal(second.body.chain.valid, true);
    assert.equal(second.body.chain.checked, 2);
    assert.equal(second.body.chain.head, second.body.receipt.digest);
    assert.equal(verifyDeletionReceiptChain(server.repo, workspaceId).valid, true);

    const listed = await api<{
      receipts: Array<{ receipt: { id: string; previousReceiptDigest: string | null }; verification: { valid: boolean } }>;
      chain: { valid: boolean; checked: number; head: string | null };
    }>(server.baseUrl, "GET", `/api/v1/workspaces/${workspaceId}/retention/receipts`, {
      cookie: session.cookie,
    });
    assert.equal(listed.status, 200);
    assert.equal(listed.body.receipts.length, 2);
    assert.equal(listed.body.chain.valid, true);
    assert.equal(listed.body.chain.checked, 2);
    assert.equal(listed.body.chain.head, second.body.receipt.digest);

    // Rewriting the first receipt breaks both its digest and the chain.
    server.repo.db
      .prepare("UPDATE deletion_receipts SET deleted_json = ? WHERE id = ?")
      .run(JSON.stringify({ traces: 99 }), first.body.receipt.id);
    const broken = await api<{
      chain: { valid: boolean; checked: number; reason: string; brokenReceiptId: string };
    }>(server.baseUrl, "GET", `/api/v1/workspaces/${workspaceId}/retention/receipts`, {
      cookie: session.cookie,
    });
    assert.equal(broken.body.chain.valid, false);
    assert.equal(broken.body.chain.checked, 1);
    assert.equal(broken.body.chain.reason, "receipt_invalid:digest_mismatch");
    assert.equal(broken.body.chain.brokenReceiptId, first.body.receipt.id);
  } finally {
    await server.close();
  }
});

test("removing a receipt from the middle of the chain is detected as a chain break", async () => {
  const server = await startTestServer();
  try {
    const { session, workspaceId } = await fixture(server, "retention-chain-break@example.test");
    await mintWorkspaceKey(server, session, workspaceId);
    await api(server.baseUrl, "PUT", `/api/v1/workspaces/${workspaceId}/retention`, {
      cookie: session.cookie,
      csrf: session.csrfToken,
      body: { traceRetentionDays: 30, evidenceRetentionDays: 30, runRetentionDays: 30, scanRetentionDays: 30, desktopRetentionDays: 30 },
    });
    const ids: string[] = [];
    for (const tag of ["a", "b", "c"]) {
      seedTenantRows(server.repo, workspaceId, session.user.id, tag);
      const purged = await api<{ receipt: { id: string } }>(
        server.baseUrl,
        "POST",
        `/api/v1/workspaces/${workspaceId}/retention/purge`,
        { cookie: session.cookie, csrf: session.csrfToken, body: {} },
      );
      assert.equal(purged.status, 200, JSON.stringify(purged.body));
      ids.push(purged.body.receipt.id);
    }
    assert.equal(verifyDeletionReceiptChain(server.repo, workspaceId).valid, true);
    server.repo.db.prepare("DELETE FROM deletion_receipts WHERE id = ?").run(ids[1]);
    const chain = verifyDeletionReceiptChain(server.repo, workspaceId);
    assert.equal(chain.valid, false);
    assert.equal(chain.reason, "chain_break");
    assert.equal(chain.brokenReceiptId, ids[2]);
    assert.equal(chain.checked, 2);
  } finally {
    await server.close();
  }
});

test("purge with vacuum reclaims pages, truncates the WAL and keeps receipts verifiable", async () => {
  const server = await startTestServer();
  try {
    const { session, workspaceId } = await fixture(server, "retention-vacuum@example.test");
    await mintWorkspaceKey(server, session, workspaceId);
    seedTenantRows(server.repo, workspaceId, session.user.id);
    await api(server.baseUrl, "PUT", `/api/v1/workspaces/${workspaceId}/retention`, {
      cookie: session.cookie,
      csrf: session.csrfToken,
      body: { traceRetentionDays: 30, evidenceRetentionDays: 30, runRetentionDays: 30, scanRetentionDays: 30, desktopRetentionDays: 30 },
    });

    const badVacuum = await api(server.baseUrl, "POST", `/api/v1/workspaces/${workspaceId}/retention/purge`, {
      cookie: session.cookie,
      csrf: session.csrfToken,
      body: { vacuum: "yes" },
    });
    assert.equal(badVacuum.status, 400);
    assert.equal(countRows(server.repo, "traces", workspaceId), 2);

    const purged = await api<{
      receipt: { id: string; totalDeleted: number };
      verification: { valid: boolean };
      chain: { valid: boolean };
      maintenance: { vacuumed: boolean; walCheckpoint: { busy: number; log: number; checkpointed: number } };
    }>(server.baseUrl, "POST", `/api/v1/workspaces/${workspaceId}/retention/purge`, {
      cookie: session.cookie,
      csrf: session.csrfToken,
      body: { vacuum: true },
    });
    assert.equal(purged.status, 200, JSON.stringify(purged.body));
    assert.equal(purged.body.receipt.totalDeleted, 5);
    assert.equal(purged.body.verification.valid, true);
    assert.equal(purged.body.chain.valid, true);
    assert.equal(purged.body.maintenance.vacuumed, true);
    assert.equal(purged.body.maintenance.walCheckpoint.busy, 0);

    const journalMode = server.repo.db.prepare("PRAGMA journal_mode").get() as { journal_mode: string };
    assert.equal(String(journalMode.journal_mode).toLowerCase(), "wal");
    const integrity = server.repo.db.prepare("PRAGMA integrity_check").get() as { integrity_check: string };
    assert.equal(integrity.integrity_check, "ok");
    const freelist = server.repo.db.prepare("PRAGMA freelist_count").get() as { freelist_count: number };
    assert.equal(Number(freelist.freelist_count), 0);
    const walPath = `${server.config.dbPath}-wal`;
    if (existsSync(walPath)) assert.equal(statSync(walPath).size, 0);
    assert.equal(countRows(server.repo, "traces", workspaceId), 1);
    assert.equal(verifyDeletionReceiptChain(server.repo, workspaceId).valid, true);

    // A purge without vacuum still truncates the WAL and reports it.
    seedTenantRows(server.repo, workspaceId, session.user.id, "b");
    const plain = await api<{
      maintenance: { vacuumed: boolean; walCheckpoint: { busy: number } };
      chain: { valid: boolean; checked: number };
    }>(server.baseUrl, "POST", `/api/v1/workspaces/${workspaceId}/retention/purge`, {
      cookie: session.cookie,
      csrf: session.csrfToken,
      body: {},
    });
    assert.equal(plain.status, 200, JSON.stringify(plain.body));
    assert.equal(plain.body.maintenance.vacuumed, false);
    assert.equal(plain.body.maintenance.walCheckpoint.busy, 0);
    assert.equal(plain.body.chain.valid, true);
    assert.equal(plain.body.chain.checked, 2);
  } finally {
    await server.close();
  }
});

test("an unsigned receipt is refused when a signing key existed at purge time", async () => {
  const server = await startTestServer();
  try {
    const { session, workspaceId } = await fixture(server, "retention-unsigned@example.test");
    await mintWorkspaceKey(server, session, workspaceId);
    seedTenantRows(server.repo, workspaceId, session.user.id);
    await api(server.baseUrl, "PUT", `/api/v1/workspaces/${workspaceId}/retention`, {
      cookie: session.cookie,
      csrf: session.csrfToken,
      body: { traceRetentionDays: 30, evidenceRetentionDays: 30, runRetentionDays: 30, scanRetentionDays: 30, desktopRetentionDays: 30 },
    });
    const purged = await api<{ receipt: { id: string; signatureStatus: string }; verification: { valid: boolean } }>(
      server.baseUrl,
      "POST",
      `/api/v1/workspaces/${workspaceId}/retention/purge`,
      { cookie: session.cookie, csrf: session.csrfToken, body: {} },
    );
    assert.equal(purged.status, 200, JSON.stringify(purged.body));
    assert.equal(purged.body.receipt.signatureStatus, "signed");
    assert.equal(purged.body.verification.valid, true);

    // Stripping the signature keeps the digest valid (the digest never covers
    // the signature), so only the key-existed check catches the rewrite.
    server.repo.db
      .prepare("UPDATE deletion_receipts SET signature = NULL, signer_fingerprint = NULL WHERE id = ?")
      .run(purged.body.receipt.id);
    const stripped = await api<{
      verification: { valid: boolean; reason?: string; signatureValid: boolean | null; digestValid: boolean };
    }>(server.baseUrl, "GET", `/api/v1/workspaces/${workspaceId}/retention/receipts/${purged.body.receipt.id}`, {
      cookie: session.cookie,
    });
    assert.equal(stripped.body.verification.valid, false);
    assert.equal(stripped.body.verification.reason, "signature_missing");
    assert.equal(stripped.body.verification.signatureValid, false);
    assert.equal(stripped.body.verification.digestValid, true);
  } finally {
    await server.close();
  }
});

test("a purge with a workspace key refuses to write an unsigned receipt when signing is unavailable", async () => {
  const server = await startTestServer();
  try {
    const { session, workspaceId } = await fixture(server, "retention-nosign@example.test");
    await mintWorkspaceKey(server, session, workspaceId);
    seedTenantRows(server.repo, workspaceId, session.user.id);
    await api(server.baseUrl, "PUT", `/api/v1/workspaces/${workspaceId}/retention`, {
      cookie: session.cookie,
      csrf: session.csrfToken,
      body: { traceRetentionDays: 30, evidenceRetentionDays: 30, runRetentionDays: 30, scanRetentionDays: 30, desktopRetentionDays: 30 },
    });
    const journalBefore = server.repo.listRetentionJournal(20).length;

    assert.throws(
      () => runWorkspacePurge(server.repo, { masterKey: null }, workspaceId, { now: NOW, actor: "usr_admin" }),
      (error: unknown) =>
        error instanceof Error && "code" in error && (error as { code: string }).code === "master_key_unconfigured",
    );
    assert.throws(
      () =>
        runWorkspacePurge(
          server.repo,
          { masterKey: "a-different-master-key-that-cannot-unseal" },
          workspaceId,
          { now: NOW, actor: "usr_admin" },
        ),
      (error: unknown) =>
        error instanceof Error && "code" in error && (error as { code: string }).code === "workspace_key_unreadable",
    );

    for (const table of ["traces", "evidence_bundles", "run_records", "scans", "desktop_evidence"]) {
      assert.equal(countRows(server.repo, table, workspaceId), 2, `${table} deletes must roll back`);
    }
    assert.equal(server.repo.listDeletionReceipts(workspaceId).length, 0);
    assert.equal(server.repo.listRetentionJournal(20).length, journalBefore);
    assert.ok(!server.repo.listEvents(workspaceId, 50).some((event) => event.type === "retention.purged"));
  } finally {
    await server.close();
  }
});

test("a receipt that was unsigned because no key existed stays valid after a key is minted", async () => {
  const server = await startTestServer();
  try {
    const { session, workspaceId } = await fixture(server, "retention-late-key@example.test");
    seedTenantRows(server.repo, workspaceId, session.user.id);
    await api(server.baseUrl, "PUT", `/api/v1/workspaces/${workspaceId}/retention`, {
      cookie: session.cookie,
      csrf: session.csrfToken,
      body: { traceRetentionDays: 30, evidenceRetentionDays: 30, runRetentionDays: 30, scanRetentionDays: 30, desktopRetentionDays: 30 },
    });
    const purged = runWorkspacePurge(server.repo, server.config, workspaceId, { now: NOW, actor: session.user.id });
    assert.equal(purged.receipt?.signatureStatus, "unsigned-digest-only");
    assert.equal(purged.verification?.valid, true);
    assert.equal(purged.verification?.reason, "unsigned_digest_only");
    await mintWorkspaceKey(server, session, workspaceId);
    const row = server.repo.deletionReceiptById(workspaceId, purged.receipt!.id)!;
    const verified = verifyDeletionReceipt(server.repo, row);
    assert.equal(verified.valid, true);
    assert.equal(verified.reason, "unsigned_digest_only");
  } finally {
    await server.close();
  }
});

test("the receipt chain follows purge order when the clock steps backwards", async () => {
  const server = await startTestServer();
  try {
    const { session, workspaceId } = await fixture(server, "retention-clock@example.test");
    await mintWorkspaceKey(server, session, workspaceId);
    await api(server.baseUrl, "PUT", `/api/v1/workspaces/${workspaceId}/retention`, {
      cookie: session.cookie,
      csrf: session.csrfToken,
      body: { traceRetentionDays: 30, evidenceRetentionDays: 30, runRetentionDays: 30, scanRetentionDays: 30, desktopRetentionDays: 30 },
    });
    seedTenantRows(server.repo, workspaceId, session.user.id, "a");
    const first = runWorkspacePurge(server.repo, server.config, workspaceId, { now: NOW, actor: "usr_admin" });
    seedTenantRows(server.repo, workspaceId, session.user.id, "b");
    const second = runWorkspacePurge(server.repo, server.config, workspaceId, {
      now: new Date(NOW.getTime() - DAY),
      actor: "usr_admin",
    });
    assert.equal(second.receipt?.previousReceiptDigest, first.receipt?.digest);
    assert.equal(second.chain?.valid, true, JSON.stringify(second.chain));
    assert.equal(second.chain?.checked, 2);
    assert.equal(server.repo.latestDeletionReceipt(workspaceId)?.id, second.receipt?.id);
    assert.equal(server.repo.listDeletionReceipts(workspaceId)[0]?.id, second.receipt?.id);
  } finally {
    await server.close();
  }
});

test("retention policy updates refuse unknown fields and an empty body", async () => {
  const server = await startTestServer();
  try {
    const { session, workspaceId } = await fixture(server, "retention-fields@example.test");
    seedTenantRows(server.repo, workspaceId, session.user.id);
    const put = (body: Record<string, unknown>) =>
      api<{ error?: { message: string } }>(server.baseUrl, "PUT", `/api/v1/workspaces/${workspaceId}/retention`, {
        cookie: session.cookie,
        csrf: session.csrfToken,
        body,
      });
    const typo = await put({ traceRetentionDay: 30 });
    assert.equal(typo.status, 400);
    assert.match(typo.body.error?.message ?? "", /Unknown retention policy field/);
    const empty = await put({});
    assert.equal(empty.status, 400);
    assert.match(empty.body.error?.message ?? "", /at least one field/);
    // Nothing was stored, so the workspace is not scheduled for automatic purge.
    assert.equal(server.repo.workspaceRetentionPolicy(workspaceId), undefined);
    const ok = await put({ traceRetentionDays: 30 });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
  } finally {
    await server.close();
  }
});
