/**
 * Pilot observability: the admin metrics snapshot, the structured lifecycle
 * event line, and the backup/restore drill.
 *
 * Every HTTP test boots the real app with real guards. The restore tests use a
 * throwaway directory and the real pilot tables, so a copy is verified against
 * the same schema the service writes.
 *
 * Integrate-first note: the backup engine is SQLite (`VACUUM INTO` here, the
 * same consistent-copy path as `sqlite3 .backup`); the tests exercise that
 * engine rather than a home-grown archive format.
 */

import assert from "node:assert/strict";
import {
  copyFileSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  truncateSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";
import { addMemberOrFail, createWorkspace, mintTokenOrFail, registerUser } from "./auth-helpers.ts";
import { api, startTestServer, type ApiCallResult, type TestServer } from "./support.ts";
import {
  backupPilotDatabase,
  inspectPilotDatabase,
  PilotBackupError,
  restorePilotDatabase,
  type PilotBackupErrorCode,
} from "../src/pilot/backup.ts";
import { MIGRATIONS, migrate } from "../src/db/schema.ts";

const VALID_INTAKE = {
  org: "Acme Robotics",
  contactName: "Dana Diaz",
  contactEmail: "dana@acme.example",
  target: "acme/actuator-firmware",
  scope:
    "We need an offline-verifiable gate in front of the firmware release pipeline so every build ships " +
    "with a receipt an auditor can check without network access, starting with the nuts-and-bolts " +
    "controller and the two release jobs that currently have no evidence trail at all.",
  dataSensitivity: "internal",
  timeline: "this_quarter",
  budgetBand: "15k_40k",
  consent: true,
  source: "pilot-form",
} as const;

interface Rig {
  server: TestServer;
  workspaceId: string;
  adminToken: string;
  viewerToken: string;
  approverToken: string;
}

interface MetricsBody {
  schemaVersion: number;
  module: string;
  generatedAt: string;
  requests: { byStage: Record<string, number> };
  qualification: { byBand: Record<string, number> };
  stageTransitions: { byActorRole: Record<string, number> };
  deliveryRuns: { byState: Record<string, number> };
  gateRefusals: number;
  intake: { rateLimitHits: number };
  auditExport: { runs: number };
}

async function makeRig(
  options: { eventSink?: string; intakeLimit?: number; dbPath?: string } = {},
): Promise<Rig> {
  const server = await startTestServer({
    ...(options.dbPath ? { dbPath: options.dbPath } : {}),
    pilot: {
      workspaceId: null,
      intakeLimitPerWindow: options.intakeLimit ?? 1_000,
      intakeEmailLimitPerWindow: 1_000,
      retentionDays: 365,
      ...(options.eventSink === undefined ? {} : { eventSink: options.eventSink }),
    },
  });
  try {
    const owner = await registerUser(server, "owner@observability.test", { name: "Pilot Owner" });
    const workspace = await createWorkspace(server, owner, "Pilot Observability");
    await registerUser(server, "approver@observability.test", { name: "Gate Approver" });
    await addMemberOrFail(server, owner, workspace.id, "approver@observability.test", "approver");
    const adminToken = (await mintTokenOrFail(server, owner, workspace.id, "admin token", "admin")).token;
    const viewerToken = (await mintTokenOrFail(server, owner, workspace.id, "viewer token", "viewer")).token;
    const approverToken = (await mintTokenOrFail(server, owner, workspace.id, "approver token", "approver"))
      .token;
    server.config.pilot.workspaceId = workspace.id;
    return { server, workspaceId: workspace.id, adminToken, viewerToken, approverToken };
  } catch (error) {
    await server.close();
    throw error;
  }
}

async function submitIntake(rig: Rig, overrides: Record<string, unknown> = {}): Promise<ApiCallResult> {
  return api(rig.server.baseUrl, "POST", "/api/v1/pilot/intake", {
    body: { ...VALID_INTAKE, ...overrides },
  });
}

async function createIntake(rig: Rig, overrides: Record<string, unknown> = {}): Promise<{ publicId: string }> {
  const result = await submitIntake(rig, overrides);
  assert.equal(result.status, 201, `intake failed: ${JSON.stringify(result.body)}`);
  return (result.body as { request: { publicId: string } }).request;
}

async function decideGate(
  rig: Rig,
  id: string,
  body: { gate: string; decision: string; note?: string },
): Promise<ApiCallResult> {
  return api(rig.server.baseUrl, "POST", `/api/v1/pilot/requests/${id}/approvals`, {
    body,
    token: rig.approverToken,
  });
}

async function transition(
  rig: Rig,
  id: string,
  body: { stage: string; note?: string },
): Promise<ApiCallResult> {
  return api(rig.server.baseUrl, "POST", `/api/v1/pilot/requests/${id}/transition`, {
    body,
    token: rig.adminToken,
  });
}

async function getMetrics(rig: Rig, token?: string): Promise<ApiCallResult<MetricsBody>> {
  return api<MetricsBody>(rig.server.baseUrl, "GET", "/api/v1/pilot/metrics", token ? { token } : {});
}

async function exportAudit(rig: Rig, token: string | undefined, query: string): Promise<ApiCallResult> {
  return api(rig.server.baseUrl, "GET", `/api/v1/pilot/audit/export${query}`, token ? { token } : {});
}

function assertRefused(
  work: () => unknown,
  allowed: PilotBackupErrorCode[],
  label: string,
): PilotBackupError {
  try {
    work();
  } catch (error) {
    assert.ok(error instanceof PilotBackupError, `${label}: expected PilotBackupError, got ${String(error)}`);
    assert.ok(
      allowed.includes(error.code),
      `${label}: expected one of ${allowed.join(", ")}, got ${error.code} (${error.message})`,
    );
    return error;
  }
  assert.fail(`${label}: expected a refusal, the call returned`);
}

function today(): string {
  return new Date().toISOString().slice(0, 10);
}

describe("pilot metrics", () => {
  it("requires admin and returns the documented shape with zero-filled stages", async () => {
    const rig = await makeRig();
    try {
      assert.equal((await getMetrics(rig)).status, 401, "no credential is unauthenticated");
      const viewer = await getMetrics(rig, rig.viewerToken);
      assert.equal(viewer.status, 403, "a viewer reads the queue, not the counters");

      const result = await getMetrics(rig, rig.adminToken);
      assert.equal(result.status, 200, JSON.stringify(result.body));
      const body = result.body;
      assert.equal(body.schemaVersion, 1);
      assert.equal(body.module, "pilot");
      assert.match(body.generatedAt, /^\d{4}-\d{2}-\d{2}T/);
      assert.deepEqual(Object.keys(body.requests.byStage).sort(), [
        "closed",
        "intake",
        "onboarding",
        "proposed",
        "qualified",
        "review",
        "running",
        "signed",
      ]);
      assert.deepEqual(Object.keys(body.qualification.byBand).sort(), ["accept", "decline", "review"]);
      assert.deepEqual(Object.keys(body.deliveryRuns.byState).sort(), [
        "blocked",
        "closed",
        "queued",
        "review",
        "running",
      ]);
      assert.deepEqual(body.stageTransitions.byActorRole, {
        owner: 0,
        admin: 0,
        approver: 0,
        viewer: 0,
        public: 0,
        unknown: 0,
      });
      assert.equal(body.gateRefusals, 0);
      assert.equal(body.intake.rateLimitHits, 0);
      assert.equal(body.auditExport.runs, 0);
      for (const count of Object.values(body.requests.byStage)) assert.equal(count, 0);
    } finally {
      await rig.server.close();
    }
  });

  it("counts requests, bands, transitions and gate refusals without leaking the record", async () => {
    const rig = await makeRig();
    try {
      const request = await createIntake(rig);
      const id = (await getRequestId(rig, request.publicId)) ?? "";

      const approval = await decideGate(rig, id, { gate: "qualified", decision: "approved" });
      assert.equal(approval.status, 201, JSON.stringify(approval.body));
      const moved = await transition(rig, id, { stage: "qualified" });
      assert.equal(moved.status, 200, JSON.stringify(moved.body));

      const afterMove = (await getMetrics(rig, rig.adminToken)).body;
      assert.equal(afterMove.requests.byStage.intake, 0);
      assert.equal(afterMove.requests.byStage.qualified, 1);
      assert.equal(afterMove.stageTransitions.byActorRole.admin, 1);
      assert.equal(afterMove.stageTransitions.byActorRole.approver, 0, "a gate decision is not a stage move");
      assert.equal(afterMove.qualification.byBand.accept, 1);
      assert.equal(afterMove.gateRefusals, 0);

      const second = await createIntake(rig, { contactEmail: "second@acme.example" });
      const secondId = (await getRequestId(rig, second.publicId)) ?? "";
      const refused = await decideGate(rig, secondId, {
        gate: "qualified",
        decision: "refused",
        note: "Scope is one build job, not a release pipeline.",
      });
      assert.equal(refused.status, 201, JSON.stringify(refused.body));

      const afterRefusal = (await getMetrics(rig, rig.adminToken)).body;
      assert.equal(afterRefusal.gateRefusals, 1);
      assert.equal(afterRefusal.requests.byStage.intake, 1);
      assert.equal(afterRefusal.requests.byStage.qualified, 1);
      assert.equal(afterRefusal.qualification.byBand.accept, 2);

      // The snapshot must not carry the record: not the name, org, address,
      // opaque public id, or internal row id.
      const serialized = JSON.stringify(afterRefusal);
      for (const secret of ["Dana", "Acme", "dana@acme", "second@acme", request.publicId, id]) {
        assert.ok(!serialized.includes(secret), `metrics leaked ${secret}`);
      }
    } finally {
      await rig.server.close();
    }
  });

  it("counts intake rate-limit hits and successful audit exports per process", async () => {
    const rig = await makeRig({ intakeLimit: 1 });
    try {
      await createIntake(rig);
      const limited = await submitIntake(rig, { contactEmail: "other@acme.example" });
      assert.equal(limited.status, 429);

      const beforeExport = (await getMetrics(rig, rig.adminToken)).body;
      assert.equal(beforeExport.intake.rateLimitHits, 1);
      assert.equal(beforeExport.auditExport.runs, 0);

      const range = `?from=${today()}&to=${today()}`;
      assert.equal((await exportAudit(rig, undefined, range)).status, 401);
      assert.equal((await exportAudit(rig, rig.viewerToken, range)).status, 403);
      const exported = await exportAudit(rig, rig.adminToken, range);
      assert.equal(exported.status, 200);

      const afterExport = (await getMetrics(rig, rig.adminToken)).body;
      assert.equal(afterExport.auditExport.runs, 1);
      assert.equal(afterExport.intake.rateLimitHits, 1, "reading the counters does not move them");
    } finally {
      await rig.server.close();
    }
  });
});

/** Resolve the admin row id behind a public id through the admin queue. */
async function getRequestId(rig: Rig, publicId: string): Promise<string | undefined> {
  const result = await api<{ requests: Array<{ id: string; publicId: string }> }>(
    rig.server.baseUrl,
    "GET",
    "/api/v1/pilot/requests?limit=200",
    { token: rig.adminToken },
  );
  assert.equal(result.status, 200);
  return result.body.requests.find((row) => row.publicId === publicId)?.id;
}

describe("pilot structured events", () => {
  it("writes one JSON line per transition with a pseudonymous request reference", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pilot-events-"));
    const sink = join(dir, "pilot-events.jsonl");
    const rig = await makeRig({ eventSink: sink });
    try {
      const request = await createIntake(rig);
      const id = (await getRequestId(rig, request.publicId)) ?? "";

      const first = readLines(sink);
      assert.equal(first.length, 1, "one line for the intake transition");
      assert.equal(first[0]?.event, "pilot.transition");
      assert.equal(first[0]?.schema, 1);
      assert.equal(first[0]?.stage, "intake");
      assert.equal(first[0]?.role, "public");
      assert.equal(first[0]?.reasonCode, "intake.received");
      assert.match(String(first[0]?.request), /^req_[0-9a-f]{16}$/);

      const approval = await decideGate(rig, id, { gate: "qualified", decision: "approved" });
      assert.equal(approval.status, 201, JSON.stringify(approval.body));
      const moved = await transition(rig, id, { stage: "qualified" });
      assert.equal(moved.status, 200, JSON.stringify(moved.body));

      const lines = readLines(sink);
      assert.equal(lines.length, 3, "intake, gate and stage move");
      assert.deepEqual(
        lines.slice(1).map((line) => [line.stage, line.role, line.reasonCode, line.gate ?? null, line.from ?? null]),
        [
          ["intake", "approver", "gate.approved", "qualified", null],
          ["qualified", "admin", "stage.advanced", null, "intake"],
        ],
      );

      const raw = readFileSync(sink, "utf8");
      for (const secret of ["Dana", "Acme", "dana@acme", request.publicId, id, "Scope is one build job"]) {
        assert.ok(!raw.includes(secret), `event line leaked ${secret}`);
      }
      for (const line of lines) {
        assert.equal(line.request, lines[0]?.request, "all events correlate to the same request reference");
      }
    } finally {
      await rig.server.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

interface EventLine {
  event: string;
  schema: number;
  at: string;
  request: string;
  stage: string;
  role: string;
  reasonCode: string;
  from?: string;
  gate?: string;
  deliveryState?: string;
}

function readLines(path: string): EventLine[] {
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8")
    .split(/\r?\n/)
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as EventLine);
}

describe("pilot backup and restore", () => {
  it("round-trips the pilot tables and preserves every row count and the audit length", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pilot-restore-"));
    const dbPath = join(dir, "live.sqlite");
    const backupPath = join(dir, "pilot-backup.sqlite");
    const restoredPath = join(dir, "restored.sqlite");
    const rig = await makeRig({ dbPath, eventSink: "off" });
    try {
      const request = await createIntake(rig);
      const id = (await getRequestId(rig, request.publicId)) ?? "";
      assert.equal((await decideGate(rig, id, { gate: "qualified", decision: "approved" })).status, 201);
      assert.equal((await transition(rig, id, { stage: "qualified" })).status, 200);
    } finally {
      await rig.server.close();
    }

    try {
      const backup = backupPilotDatabase(dbPath, backupPath);
      assert.equal(backup.summary.schemaVersion, MIGRATIONS.length);
      assert.equal(backup.summary.tables.pilot_requests, 1);
      assert.equal(backup.summary.tables.pilot_approvals, 1);
      assert.equal(backup.summary.auditChainLength, 3, "intake, gate and stage events");

      const result = restorePilotDatabase({ backupPath, databasePath: restoredPath });
      assert.equal(result.verified, true);
      assert.equal(result.targetBefore, null, "a new target has no state to report");
      assert.equal(result.safetyCopy, null);
      assert.deepEqual(result.restored, result.backup);
      assert.deepEqual(inspectPilotDatabase(restoredPath), backup.summary);

      // The restored file is a normal database: a fresh repository migrates it
      // without changing the version, and the rows are still there.
      const reopened = new DatabaseSync(restoredPath);
      try {
        const count = reopened.prepare("SELECT COUNT(*) AS total FROM pilot_events").get() as { total: number };
        assert.equal(Number(count.total), 3);
      } finally {
        reopened.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("refuses a truncated, an older and a partial backup before touching the target", () => {
    const dir = mkdtempSync(join(tmpdir(), "pilot-restore-refuse-"));
    const dbPath = join(dir, "source.sqlite");
    const backupPath = join(dir, "good.sqlite");
    const targetPath = join(dir, "target.sqlite");
    try {
      // Build a current-schema database directly; the restore policy does not
      // depend on the HTTP surface.
      const source = new DatabaseSync(dbPath);
      try {
        migrate(source);
      } finally {
        source.close();
      }
      backupPilotDatabase(dbPath, backupPath);

      const truncated = join(dir, "truncated.sqlite");
      copyFileSync(backupPath, truncated);
      truncateSync(truncated, 512);
      assertRefused(
        () => restorePilotDatabase({ backupPath: truncated, databasePath: targetPath }),
        ["backup_unreadable", "backup_corrupt", "backup_missing_table"],
        "truncated backup",
      );
      assert.equal(existsSync(targetPath), false, "a refused restore must not create the target");

      const older = join(dir, "older.sqlite");
      copyFileSync(backupPath, older);
      const olderDb = new DatabaseSync(older);
      try {
        olderDb.exec(`PRAGMA user_version = ${MIGRATIONS.length - 1}`);
      } finally {
        olderDb.close();
      }
      assertRefused(
        () => restorePilotDatabase({ backupPath: older, databasePath: targetPath }),
        ["backup_schema_older"],
        "older schema",
      );

      const partial = join(dir, "partial.sqlite");
      copyFileSync(backupPath, partial);
      const partialDb = new DatabaseSync(partial);
      try {
        partialDb.exec("DROP TABLE pilot_delivery_evidence");
      } finally {
        partialDb.close();
      }
      assertRefused(
        () => restorePilotDatabase({ backupPath: partial, databasePath: targetPath }),
        ["backup_missing_table"],
        "missing pilot table",
      );
      assert.equal(existsSync(targetPath), false, "no refusal may leave a half-restored target");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
