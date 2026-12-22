/**
 * Persisted rate limits and automatic retention.
 *
 * Deterministic and crash-recovery shaped: a real SQLite repository, a fake
 * clock passed as a number/Date, no sleeps and no network. Covers restart
 * survival, window edges, fail-closed behaviour when the store dies, and a
 * retention sweep that must delete only eligible rows.
 */

import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Repository } from "../src/db/repository.ts";
import {
  SlidingWindowLimiter,
  repositoryRateLimitStore,
  type RateLimitLogger,
} from "../src/http/rate-limit.ts";
import { runRetention } from "../src/retention/service.ts";

const DAY = 86_400_000;

function tempRepo() {
  const dir = mkdtempSync(join(tmpdir(), "dirgha-cp-retention-"));
  const path = join(dir, "test.sqlite");
  return {
    repo: new Repository(path),
    path,
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

function seedWorkspace(repo: Repository, tag: string): string {
  const now = new Date().toISOString();
  const user = repo.createUser({
    id: `usr_${tag}`,
    email: `${tag}@example.test`,
    name: tag,
    passwordHash: "not-used",
    createdAt: now,
  });
  const workspace = repo.createWorkspace({
    id: `wsp_${tag}`,
    name: tag,
    slug: tag,
    createdBy: user.id,
    createdAt: now,
  });
  return workspace.id;
}

function approval(repo: Repository, workspaceId: string, id: string, expiresAt: string) {
  repo.createApproval({
    id,
    workspaceId,
    tool: "shell",
    action: "exec",
    target: "ls",
    inputJson: "{}",
    hostDigest: "digest",
    ttlSeconds: 45,
    requestedAt: new Date(Date.parse(expiresAt) - 45_000).toISOString(),
    expiresAt,
  });
}

test("rate limits survive a simulated restart and keep the window", () => {
  const { repo, path, cleanup } = tempRepo();
  const store = repositoryRateLimitStore(repo);
  const first = new SlidingWindowLimiter(2, 1_000, { bucket: "test.restart", store });
  assert.equal(first.take("client", 1_000), true);
  assert.equal(first.take("client", 1_001), true);
  assert.equal(first.take("client", 1_002), false);
  repo.close();

  const reopened = new Repository(path);
  try {
    const afterRestart = new SlidingWindowLimiter(2, 1_000, {
      bucket: "test.restart",
      store: repositoryRateLimitStore(reopened),
    });
    // Both persisted hits are still inside the window: no fresh budget.
    assert.equal(afterRestart.take("client", 1_050), false);
    assert.equal(afterRestart.take("client", 2_001), true);
  } finally {
    reopened.close();
    cleanup();
  }
});

test("window edge: a hit exactly one window old no longer counts", () => {
  const limiter = new SlidingWindowLimiter(1, 1_000);
  assert.equal(limiter.take("k", 0), true);
  assert.equal(limiter.take("k", 999), false);
  assert.equal(limiter.take("k", 1_000), true);
});

test("store errors fail closed: the in-memory limit still applies", () => {
  const warnings: string[] = [];
  const logger: RateLimitLogger = { warn: (message) => warnings.push(message) };
  const broken = {
    load(): number[] {
      throw new Error("store unavailable");
    },
    record(): void {
      throw new Error("store unavailable");
    },
  };
  const limiter = new SlidingWindowLimiter(1, 1_000, { bucket: "test.broken", store: broken, logger });
  assert.equal(limiter.take("client", 0), true);
  assert.equal(limiter.take("client", 1), false, "must not become unlimited during an outage");
  assert.ok(warnings.length >= 1, "the failure is reported, not swallowed");
});

test("retention deletes only eligible approvals and rotated exports", () => {
  const { repo, cleanup } = tempRepo();
  try {
    const ws = seedWorkspace(repo, "retention-one");
    const now = new Date("2026-12-22T12:00:00.000Z");
    const iso = (offsetMs: number) => new Date(now.getTime() - offsetMs).toISOString();

    // Eligible: expired 125 s ago, grace is 60 s.
    approval(repo, ws, "appr_old", iso(125_000));
    // Ineligible: expired, but only 10 s ago (inside grace).
    approval(repo, ws, "appr_grace", iso(10_000));
    // Ineligible: still pending.
    approval(repo, ws, "appr_pending", new Date(now.getTime() + 3_600_000).toISOString());
    // Ineligible: approved, even though old.
    approval(repo, ws, "appr_approved", iso(125_000));
    repo.db.prepare("UPDATE approvals SET status = 'approved', decided_at = ? WHERE id = ?").run(iso(100_000), "appr_approved");
    repo.expireApprovals(now.toISOString());

    const ws2 = seedWorkspace(repo, "retention-two");
    repo.recordAuditExportArtifact({ id: "aexp_a", workspaceId: ws, format: "json", bodyDigest: "d1", generatedAt: iso(91 * DAY), payload: "{}" });
    repo.recordAuditExportArtifact({ id: "aexp_b", workspaceId: ws, format: "json", bodyDigest: "d2", generatedAt: iso(2 * DAY), payload: "{}" });
    repo.recordAuditExportArtifact({ id: "aexp_c", workspaceId: ws, format: "ndjson", bodyDigest: "d3", generatedAt: iso(0), payload: "h" });
    repo.recordAuditExportArtifact({ id: "aexp_d", workspaceId: ws2, format: "json", bodyDigest: "d4", generatedAt: iso(200 * DAY), payload: "{}" });

    const result = runRetention(repo, now, {
      approvalGraceSeconds: 60,
      auditExportRetentionDays: 90,
      batchLimit: 500,
      intervalMs: 0,
    });

    assert.equal(result.approvalsDeleted, 1);
    assert.equal(result.auditExportsDeleted, 1);
    const survivors = ["appr_grace", "appr_pending", "appr_approved"].map((id) => repo.approvalById(id)?.id);
    assert.deepEqual(survivors, ["appr_grace", "appr_pending", "appr_approved"]);
    assert.equal(repo.approvalById("appr_old"), undefined);
    // The unrotated old export in ws2 is not retention-eligible.
    assert.deepEqual(repo.listAuditExportArtifacts(ws).map((a) => a.id), ["aexp_b", "aexp_c"]);
    assert.deepEqual(repo.listAuditExportArtifacts(ws2).map((a) => a.id), ["aexp_d"]);

    const journal = repo.listRetentionJournal(10).map((row) => [row.table, row.deleted]);
    assert.deepEqual(journal, [["audit_export_artifacts", 1], ["approvals", 1]]);
  } finally {
    repo.close();
    cleanup();
  }
});

test("retention drains in bounded batches and journals each one", () => {
  const { repo, cleanup } = tempRepo();
  try {
    const ws = seedWorkspace(repo, "retention-batch");
    const now = new Date("2026-12-22T12:00:00.000Z");
    const old = new Date(now.getTime() - 10 * DAY).toISOString();
    for (const id of ["b1", "b2", "b3"]) approval(repo, ws, id, old);
    repo.expireApprovals(now.toISOString());

    const result = runRetention(repo, now, {
      approvalGraceSeconds: 60,
      auditExportRetentionDays: 90,
      batchLimit: 1,
      intervalMs: 0,
    });
    assert.equal(result.approvalsDeleted, 3);
    const approvalJournal = repo.listRetentionJournal(10).filter((row) => row.table === "approvals");
    assert.equal(approvalJournal.length, 3);
    assert.ok(approvalJournal.every((row) => row.deleted === 1));
  } finally {
    repo.close();
    cleanup();
  }
});
