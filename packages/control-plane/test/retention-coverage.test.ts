/**
 * Retention coverage for the tables beyond approvals, audit exports and
 * rate-limit windows.
 *
 * Real SQLite repository, a fixed clock, direct row seeds and no sleeps. The
 * suite proves four things per covered table: a row past its window is
 * deleted, a younger row survives, a live row (pending, unexpired or
 * unaccepted-but-live) is never selected, and the sweep journals what it did.
 * Configuration is proved to fail closed, and the scheduler is proved to run
 * once at startup and to survive a restart.
 */

import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Repository } from "../src/db/repository.ts";
import { loadConfig } from "../src/config.ts";
import { resolveRetentionConfig } from "../src/retention/config.ts";
import { runRetention, startRetentionScheduler } from "../src/retention/service.ts";

const DAY = 86_400_000;
const NOW = new Date("2026-12-22T12:00:00.000Z");

function iso(offsetMs: number): string {
  return new Date(NOW.getTime() + offsetMs).toISOString();
}
const ago = (days: number): string => iso(-days * DAY);
const ahead = (days: number): string => iso(days * DAY);
const hoursAgo = (hours: number): string => iso(-hours * 3_600_000);
const hoursAhead = (hours: number): string => iso(hours * 3_600_000);

function tempRepo() {
  const dir = mkdtempSync(join(tmpdir(), "dirgha-cp-retention-coverage-"));
  const path = join(dir, "test.sqlite");
  return { repo: new Repository(path), path, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

function seed(repo: Repository, tag: string): { userId: string; workspaceId: string } {
  const user = repo.createUser({
    id: `usr_${tag}`,
    email: `${tag}@example.test`,
    name: tag,
    passwordHash: "not-used",
    createdAt: NOW.toISOString(),
  });
  const workspace = repo.createWorkspace({
    id: `wsp_${tag}`,
    name: tag,
    slug: tag,
    createdBy: user.id,
    createdAt: NOW.toISOString(),
  });
  return { userId: user.id, workspaceId: workspace.id };
}

const config = {
  approvalGraceSeconds: 86_400,
  auditExportRetentionDays: 90,
  ephemeralGraceSeconds: 3_600,
  terminalRecordRetentionDays: 90,
  accessRetentionDays: 30,
  contactSubmissionRetentionDays: 180,
  billingWebhookRetentionDays: 400,
  costLedgerRetentionDays: 365,
  eventRetentionDays: 90,
  batchLimit: 500,
  intervalMs: 0,
} as const;

function seedEveryTable(repo: Repository): { userId: string; workspaceId: string } {
  const { userId, workspaceId } = seed(repo, "coverage");
  const insert = (sql: string, ...args: Array<string | number | null>) => repo.db.prepare(sql).run(...args);

  // Access rows.
  insert(
    "INSERT INTO sessions (id, user_id, token_hash, csrf_hash, created_at, expires_at) VALUES (?,?,?,?,?,?)",
    "ses_old", userId, "th_old", "cs_old", ago(60), ago(31),
  );
  insert(
    "INSERT INTO sessions (id, user_id, token_hash, csrf_hash, created_at, expires_at) VALUES (?,?,?,?,?,?)",
    "ses_live", userId, "th_live", "cs_live", ago(1), ahead(1),
  );
  insert(
    `INSERT INTO workspace_invites
       (id, workspace_id, email, role, token_hash, token_prefix, created_by, created_at, expires_at)
     VALUES (?,?,?,?,?,?,?,?,?)`,
    "inv_old", workspaceId, "old@example.test", "viewer", "ih_old", "ip_old", userId, ago(60), ago(31),
  );
  insert(
    `INSERT INTO workspace_invites
       (id, workspace_id, email, role, token_hash, token_prefix, created_by, created_at, expires_at)
     VALUES (?,?,?,?,?,?,?,?,?)`,
    "inv_live", workspaceId, "live@example.test", "viewer", "ih_live", "ip_live", userId, ago(1), ahead(5),
  );
  insert(
    `INSERT INTO workspace_invites
       (id, workspace_id, email, role, token_hash, token_prefix, created_by, created_at, expires_at,
        accepted_at, accepted_by)
     VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
    "inv_accepted", workspaceId, "accepted@example.test", "viewer", "ih_acc", "ip_acc", userId,
    ago(60), ago(31), ago(31), userId,
  );
  insert(
    `INSERT INTO run_records (id, workspace_id, title, verdicts_json, created_by, created_at)
     VALUES (?,?,?,?,?,?)`,
    "run_share_parent", workspaceId, "share parent", "{}", userId, ago(60),
  );
  insert(
    `INSERT INTO run_shares
       (id, run_id, workspace_id, token_hash, token_prefix, created_by, created_at, expires_at)
     VALUES (?,?,?,?,?,?,?,?)`,
    "shr_old", "run_share_parent", workspaceId, "sh_old", "sp_old", userId, ago(60), ago(31),
  );
  insert(
    `INSERT INTO run_shares
       (id, run_id, workspace_id, token_hash, token_prefix, created_by, created_at, expires_at)
     VALUES (?,?,?,?,?,?,?,?)`,
    "shr_live", "run_share_parent", workspaceId, "sh_live", "sp_live", userId, ago(1), ahead(5),
  );

  // Dead ephemeral rows.
  for (const [state, expires] of [["oauth_old", hoursAgo(2)], ["oauth_live", hoursAhead(1)]] as const) {
    insert(
      `INSERT INTO oauth_states (state_hash, provider, code_verifier, redirect_uri, created_at, expires_at)
       VALUES (?,?,?,?,?,?)`,
      state, "github", "verifier", "http://localhost/cb", ago(1), expires,
    );
  }
  for (const [token, expires] of [["mfa_old", hoursAgo(2)], ["mfa_live", hoursAhead(1)]] as const) {
    insert(
      "INSERT INTO mfa_challenges (token_hash, user_id, expires_at, created_at) VALUES (?,?,?,?)",
      token, userId, expires, ago(1),
    );
  }
  for (const [token, expires] of [["wch_old", hoursAgo(2)], ["wch_live", hoursAhead(1)]] as const) {
    insert(
      "INSERT INTO webauthn_challenges (token_hash, user_id, purpose, expires_at, created_at) VALUES (?,?,?,?,?)",
      token, userId, "step_up", expires, ago(1),
    );
  }
  for (const [id, expires] of [["pair_old", hoursAgo(2)], ["pair_live", hoursAhead(1)]] as const) {
    insert(
      `INSERT INTO pairing_codes (id, code_hash, user_id, device_name, created_at, expires_at)
       VALUES (?,?,?,?,?,?)`,
      id, `h_${id}`, userId, "phone", ago(1), expires,
    );
  }
  for (const [surface, expires] of [["web", hoursAgo(2)], ["cli", hoursAhead(1)]] as const) {
    insert(
      `INSERT INTO shared_project_presence
         (workspace_id, user_id, surface, target_kind, target_id, last_seen_at, expires_at)
       VALUES (?,?,?,?,?,?,?)`,
      workspaceId, userId, surface, "project", "", ago(1), expires,
    );
  }
  for (const [key, expires] of [["idem_old", hoursAgo(2)], ["idem_live", hoursAhead(1)]] as const) {
    insert(
      `INSERT INTO idempotency_keys
         (workspace_id, scope, key_hash, request_hash, status, expires_at, created_at, updated_at)
       VALUES (?,?,?,?,?,?,?,?)`,
      workspaceId, "scope", key, "rh", "completed", expires, ago(1), ago(1),
    );
  }
  for (const [bucket, until] of [["email:old", NOW.getTime() - 3_600_000], ["email:live", NOW.getTime() + 3_600_000]] as const) {
    insert(
      `INSERT INTO login_lockouts
         (bucket_key, failure_count, window_started_at_ms, locked_until_ms, updated_at)
       VALUES (?,?,?,?,?)`,
      bucket, 5, NOW.getTime() - 7_200_000, until, ago(1),
    );
  }

  // Terminal operational rows.
  insert(
    `INSERT INTO automations (id, workspace_id, name, prompt, trigger_type, created_by, created_at, updated_at)
     VALUES (?,?,?,?,?,?,?,?)`,
    "auto_1", workspaceId, "nightly", "do it", "interval", userId, ago(400), ago(400),
  );
  for (const [id, status, fireAt] of [
    ["tmr_fired_old", "fired", ago(91)],
    ["tmr_fired_live", "fired", ago(1)],
    ["tmr_pending_old", "pending", ago(91)],
  ] as const) {
    insert(
      `INSERT INTO automation_timers
         (id, workspace_id, automation_id, fire_at, status, created_by, created_at, updated_at)
       VALUES (?,?,?,?,?,?,?,?)`,
      id, workspaceId, "auto_1", fireAt, status, userId, ago(400), ago(400),
    );
  }
  insert(
    `INSERT INTO automation_event_triggers
       (id, automation_id, workspace_id, provider, signing_secret_ciphertext, signing_secret_hash,
        created_by, created_at, updated_at)
     VALUES (?,?,?,?,?,?,?,?,?)`,
    "trg_1", "auto_1", workspaceId, "linear", "cipher", "hash", userId, ago(400), ago(400),
  );
  for (const [id, received] of [["del_old", ago(91)], ["del_live", ago(1)]] as const) {
    insert(
      `INSERT INTO automation_event_deliveries
         (id, trigger_id, workspace_id, provider, provider_event_id, internal_event_type,
          payload_digest, received_at)
       VALUES (?,?,?,?,?,?,?,?)`,
      id, "trg_1", workspaceId, "linear", `evt_${id}`, "issue.created", "digest", received,
    );
  }
  for (const [id, status, createdAt] of [
    ["cnt_old", "sent", ago(181)],
    ["cnt_live", "sent", ago(1)],
    ["cnt_pending_old", "pending", ago(181)],
  ] as const) {
    insert(
      `INSERT INTO contact_submissions
         (id, name, email, source, message, status, created_at, updated_at)
       VALUES (?,?,?,?,?,?,?,?)`,
      id, "n", `${id}@example.test`, "web", "hello", status, createdAt, createdAt,
    );
  }
  for (const [id, received] of [["bwh_old", ago(401)], ["bwh_live", ago(1)]] as const) {
    insert(
      "INSERT INTO billing_webhook_events (id, provider, event_id, event_type, received_at) VALUES (?,?,?,?,?)",
      id, "razorpay", `e_${id}`, "invoice.paid", received,
    );
  }
  for (const [id, createdAt] of [["evt_old", ago(91)], ["evt_live", ago(1)]] as const) {
    insert(
      "INSERT INTO events (id, workspace_id, type, payload_json, created_at) VALUES (?,?,?,?,?)",
      id, workspaceId, "test", "{}", createdAt,
    );
  }
  for (const [id, createdAt] of [["cost_old", ago(366)], ["cost_live", ago(1)]] as const) {
    insert(
      `INSERT INTO avatar_cost_ledger (id, workspace_id, model, created_at) VALUES (?,?,?,?)`,
      id, workspaceId, "test-model", createdAt,
    );
  }
  return { userId, workspaceId };
}

test("sweep removes dead rows across every covered table and keeps younger and live rows", () => {
  const { repo, cleanup } = tempRepo();
  try {
    const { workspaceId } = seedEveryTable(repo);
    const result = runRetention(repo, NOW, config);

    assert.equal(result.approvalsDeleted, 0);
    assert.equal(result.auditExportsDeleted, 0);
    assert.equal(result.rateLimitHitsDeleted, 0);

    const counts: Record<string, number> = {
      sessions: 1,
      workspace_invites: 1,
      run_shares: 1,
      oauth_states: 1,
      mfa_challenges: 1,
      webauthn_challenges: 1,
      pairing_codes: 1,
      shared_project_presence: 1,
      idempotency_keys: 1,
      login_lockouts: 1,
      automation_timers: 1,
      automation_event_deliveries: 1,
      contact_submissions: 1,
      billing_webhook_events: 1,
      events: 1,
      avatar_cost_ledger: 1,
    };
    assert.deepEqual(result.deletedByTable, counts);

    const count = (sql: string, ...args: Array<string | number>) =>
      Number((repo.db.prepare(sql).get(...args) as { n: number }).n);
    assert.equal(count("SELECT COUNT(*) AS n FROM sessions WHERE id = 'ses_old'"), 0);
    assert.equal(count("SELECT COUNT(*) AS n FROM sessions WHERE id = 'ses_live'"), 1);
    assert.equal(count("SELECT COUNT(*) AS n FROM workspace_invites WHERE id = 'inv_old'"), 0);
    assert.equal(count("SELECT COUNT(*) AS n FROM workspace_invites WHERE id = 'inv_live'"), 1);
    assert.equal(count("SELECT COUNT(*) AS n FROM workspace_invites WHERE id = 'inv_accepted'"), 1);
    assert.equal(count("SELECT COUNT(*) AS n FROM run_shares WHERE id = 'shr_live'"), 1);
    assert.equal(count("SELECT COUNT(*) AS n FROM oauth_states WHERE state_hash = 'oauth_live'"), 1);
    assert.equal(count("SELECT COUNT(*) AS n FROM mfa_challenges WHERE token_hash = 'mfa_live'"), 1);
    assert.equal(count("SELECT COUNT(*) AS n FROM webauthn_challenges WHERE token_hash = 'wch_old'"), 0);
    assert.equal(count("SELECT COUNT(*) AS n FROM webauthn_challenges WHERE token_hash = 'wch_live'"), 1);
    assert.equal(count("SELECT COUNT(*) AS n FROM pairing_codes WHERE id = 'pair_live'"), 1);
    assert.equal(count("SELECT COUNT(*) AS n FROM shared_project_presence WHERE surface = 'cli'"), 1);
    assert.equal(count("SELECT COUNT(*) AS n FROM idempotency_keys WHERE key_hash = 'idem_live'"), 1);
    assert.equal(count("SELECT COUNT(*) AS n FROM login_lockouts WHERE bucket_key = 'email:live'"), 1);
    assert.equal(count("SELECT COUNT(*) AS n FROM automation_timers WHERE id = 'tmr_pending_old'"), 1);
    assert.equal(count("SELECT COUNT(*) AS n FROM automation_timers WHERE id = 'tmr_fired_live'"), 1);
    assert.equal(count("SELECT COUNT(*) AS n FROM automation_event_deliveries WHERE id = 'del_live'"), 1);
    assert.equal(count("SELECT COUNT(*) AS n FROM contact_submissions WHERE id = 'cnt_pending_old'"), 1);
    assert.equal(count("SELECT COUNT(*) AS n FROM contact_submissions WHERE id = 'cnt_live'"), 1);
    assert.equal(count("SELECT COUNT(*) AS n FROM billing_webhook_events WHERE id = 'bwh_live'"), 1);
    assert.equal(count("SELECT COUNT(*) AS n FROM events WHERE id = 'evt_live'"), 1);
    assert.equal(count("SELECT COUNT(*) AS n FROM avatar_cost_ledger WHERE id = 'cost_live'"), 1);

    // Every removed table wrote a journal row under its own cutoff.
    const journal = repo.listRetentionJournal(100);
    assert.equal(journal.length, 16);
    const byTable = new Map(journal.map((row) => [row.table, row]));
    assert.equal(byTable.get("sessions")?.cutoffIso, ago(30));
    assert.equal(byTable.get("oauth_states")?.cutoffIso, hoursAgo(1));
    assert.equal(byTable.get("contact_submissions")?.cutoffIso, ago(180));
    assert.equal(byTable.get("billing_webhook_events")?.cutoffIso, ago(400));
    assert.equal(byTable.get("avatar_cost_ledger")?.cutoffIso, ago(365));
    assert.ok(journal.every((row) => row.deleted === 1));
    assert.ok(journal.every((row) => row.ranAt === NOW.toISOString()));
    assert.ok(workspaceId.length > 0);
  } finally {
    repo.close();
    cleanup();
  }
});

test("a second sweep at the same clock is a no-op", () => {
  const { repo, cleanup } = tempRepo();
  try {
    seedEveryTable(repo);
    runRetention(repo, NOW, config);
    const second = runRetention(repo, NOW, config);
    assert.deepEqual(second.deletedByTable, {});
  } finally {
    repo.close();
    cleanup();
  }
});

test("the scheduler runs once at startup, is off at interval 0 and survives a restart", () => {
  const { repo, path, cleanup } = tempRepo();
  try {
    const { userId } = seed(repo, "scheduler");
    const realNow = Date.now();
    const insertSession = (id: string, expiresMs: number) =>
      repo.db
        .prepare(
          "INSERT INTO sessions (id, user_id, token_hash, csrf_hash, created_at, expires_at) VALUES (?,?,?,?,?,?)",
        )
        .run(id, userId, `th_${id}`, `cs_${id}`, new Date(realNow - 60 * DAY).toISOString(), new Date(expiresMs).toISOString());
    insertSession("ses_sched_old", realNow - 40 * DAY);
    insertSession("ses_sched_live", realNow + DAY);

    assert.equal(
      startRetentionScheduler({ repo, config: { retention: config } }),
      null,
      "intervalMs=0 is the documented off switch",
    );

    const scheduler = startRetentionScheduler(
      { repo, config: { retention: { ...config, intervalMs: 3_600_000 } } },
    );
    assert.ok(scheduler);
    scheduler?.stop();
    // The startup run happened synchronously.
    assert.equal(Number((repo.db.prepare("SELECT COUNT(*) AS n FROM sessions").get() as { n: number }).n), 1);
    assert.equal(repo.listRetentionJournal(10).length, 1);

    repo.close();
    const reopened = new Repository(path);
    try {
      // The journal and the deletion survive closing the database.
      assert.equal(reopened.listRetentionJournal(10).length, 1);
      assert.equal(Number((reopened.db.prepare("SELECT COUNT(*) AS n FROM sessions").get() as { n: number }).n), 1);
    } finally {
      reopened.close();
    }
  } finally {
    cleanup();
  }
});

test("malformed retention config fails closed and valid zero values survive", () => {
  assert.throws(
    () => loadConfig({ DIRGHA_RETENTION_BATCH_LIMIT: "not-a-number" } as NodeJS.ProcessEnv),
    /DIRGHA_RETENTION_BATCH_LIMIT must be an integer/,
  );
  assert.throws(
    () => loadConfig({ DIRGHA_RETENTION_ACCESS_DAYS: "-1" } as NodeJS.ProcessEnv),
    /DIRGHA_RETENTION_ACCESS_DAYS must be >= 0/,
  );
  assert.throws(
    () => loadConfig({ DIRGHA_RETENTION_EVENT_DAYS: "99999" } as NodeJS.ProcessEnv),
    /DIRGHA_RETENTION_EVENT_DAYS must be <= 3650/,
  );

  const zero = loadConfig({
    DIRGHA_RETENTION_INTERVAL_MS: "0",
    DIRGHA_RETENTION_EPHEMERAL_GRACE_SECONDS: "0",
  } as NodeJS.ProcessEnv).retention;
  assert.equal(zero?.intervalMs, 0);
  assert.equal(zero?.ephemeralGraceSeconds, 0);

  // A hand-built context is clamped, never allowed to delete outside bounds.
  const clamped = resolveRetentionConfig({ batchLimit: 0, accessRetentionDays: -5, intervalMs: -1 });
  assert.equal(clamped.batchLimit, 1);
  assert.equal(clamped.accessRetentionDays, 0);
  assert.equal(clamped.intervalMs, 0);
});
