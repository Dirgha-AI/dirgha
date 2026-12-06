/**
 * Pilot OS: strict intake, deterministic qualification, human gates, the
 * lifecycle refusals, the signing handoff, onboarding, the public/admin split
 * and the "no external act" boundary.
 *
 * Every HTTP call runs through the real app with real guards. Where a test needs
 * to know what was stored (the honeypot verdict, the consent bit, the scorer
 * output) it reads the row, not the API representation.
 *
 * Each helper below names its route and its verb on one line so the route-table
 * coverage test can see it; a generic `request(method, path)` wrapper would hide
 * the pattern from that scan.
 */

import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { addMemberOrFail, createWorkspace, mintTokenOrFail, registerUser } from "./auth-helpers.ts";
import { api, startTestServer, type ApiCallResult, type TestServer } from "./support.ts";
import { qualify, type QualificationInput } from "../src/pilot/qualify.ts";
import { sha256Hex } from "../src/lib/crypto.ts";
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

const PROPOSAL = {
  scopeSummary: "Gate the release pipeline, deliver signed receipts and a runbook, two-week review window.",
  priceBand: "15k_40k",
  deliverables: ["Lokahi manifest for the release jobs", "Signed trace bundle per build", "Operator runbook"],
  exclusions: ["Hosted infrastructure", "24/7 on-call"],
  acceptanceCriteria: [
    "Every release job produces a signed trace an auditor can verify offline",
    "The operator runbook is reviewed by Acme before the final review gate",
  ],
  startDate: "2026-12-15",
  endDate: "2027-01-15",
  documentRef: "sow/2026-12/acme-robotics-v1.pdf",
  signers: [
    { name: "Dana Diaz", email: "dana@acme.example", role: "client" },
    { name: "Pilot Legal", email: "legal@dirgha.ai", role: "dirgha" },
  ],
};

interface Rig {
  server: TestServer;
  workspaceId: string;
  ownerId: string;
  ownerToken: string;
  adminToken: string;
  approverToken: string;
  viewerToken: string;
  ownerCookie: string;
  /** The approver is a separate human, so the audit shows a different identity. */
  approverCookie: string;
  approverCsrf: string;
}

interface CreatedIntake {
  publicId: string;
  stage: string;
  createdAt: string;
  statusPath: string;
}

interface PilotDetail {
  request: { id: string; publicId: string; stage: string };
  qualification: { score: number; band: string; factors: Array<{ field: string; points: number }> } | null;
  approvals: Array<{ gate: string; decision: string }>;
  proposal: { id: string; version: number; status: string } | null;
  onboarding: { complete: boolean } | null;
  events: Array<{ type: string }>;
}

async function makeRig(
  options: { intakeLimit?: number; intakeEmailLimit?: number; retentionDays?: number; configure?: boolean } = {},
): Promise<Rig> {
  const server = await startTestServer({
    pilot: {
      workspaceId: null,
      intakeLimitPerWindow: options.intakeLimit ?? 1_000,
      intakeEmailLimitPerWindow: options.intakeEmailLimit ?? 1_000,
      retentionDays: options.retentionDays ?? 365,
    },
  });
  const owner = await registerUser(server, "owner@pilot.test", { name: "Pilot Owner" });
  const gateApprover = await registerUser(server, "approver@pilot.test", { name: "Gate Approver" });
  const workspace = await createWorkspace(server, owner, "Pilot Pipeline");
  await addMemberOrFail(server, owner, workspace.id, "approver@pilot.test", "approver");
  const ownerToken = await mintTokenOrFail(server, owner, workspace.id, "owner token", "owner");
  const admin = await mintTokenOrFail(server, owner, workspace.id, "admin token", "admin");
  const approver = await mintTokenOrFail(server, owner, workspace.id, "approver token", "approver");
  const viewer = await mintTokenOrFail(server, owner, workspace.id, "viewer token", "viewer");
  if (options.configure !== false) server.config.pilot.workspaceId = workspace.id;
  return {
    server,
    workspaceId: workspace.id,
    ownerId: owner.user.id,
    ownerToken: ownerToken.token,
    adminToken: admin.token,
    approverToken: approver.token,
    viewerToken: viewer.token,
    ownerCookie: owner.cookie,
    approverCookie: gateApprover.cookie,
    approverCsrf: gateApprover.csrfToken,
  };
}

async function submitIntake(
  rig: Rig,
  overrides: Record<string, unknown> = {},
  headers?: Record<string, string>,
): Promise<ApiCallResult> {
  return api(rig.server.baseUrl, "POST", "/api/v1/pilot/intake", {
    body: { ...VALID_INTAKE, ...overrides },
    ...(headers ? { headers } : {}),
  });
}

async function createIntake(rig: Rig, overrides: Record<string, unknown> = {}): Promise<CreatedIntake> {
  const result = await submitIntake(rig, overrides);
  assert.equal(result.status, 201, `intake failed: ${JSON.stringify(result.body)}`);
  return (result.body as { request: CreatedIntake }).request;
}

async function listRequests(rig: Rig, token: string | undefined, query = ""): Promise<ApiCallResult> {
  return api(rig.server.baseUrl, "GET", `/api/v1/pilot/requests${query}`, token ? { token } : {});
}

async function getRequest(rig: Rig, id: string): Promise<ApiCallResult> {
  return api(rig.server.baseUrl, "GET", `/api/v1/pilot/requests/${id}`, { token: rig.adminToken });
}

async function getStatus(rig: Rig, publicId: string): Promise<ApiCallResult> {
  return api(rig.server.baseUrl, "GET", `/api/v1/pilot/status/${publicId}`);
}

async function decideGate(
  rig: Rig,
  id: string,
  body: { gate: string; decision: string; note?: string },
  token?: string,
): Promise<ApiCallResult> {
  // The approver signs in as themselves, so the stored record names a real
  // second human rather than the token's creator.
  return api(rig.server.baseUrl, "POST", `/api/v1/pilot/requests/${id}/approvals`, {
    body,
    ...(token ? { token } : { cookie: rig.approverCookie, csrf: rig.approverCsrf }),
  });
}

async function transition(
  rig: Rig,
  id: string,
  body: { stage: string; note?: string },
  token = rig.adminToken,
): Promise<ApiCallResult> {
  return api(rig.server.baseUrl, "POST", `/api/v1/pilot/requests/${id}/transition`, { body, token });
}

async function createProposal(rig: Rig, id: string, body: unknown): Promise<ApiCallResult> {
  return api(rig.server.baseUrl, "POST", `/api/v1/pilot/requests/${id}/proposals`, {
    body,
    token: rig.adminToken,
  });
}

async function setProposalStatus(rig: Rig, id: string, proposalId: string, body: unknown): Promise<ApiCallResult> {
  return api(rig.server.baseUrl, "PATCH", `/api/v1/pilot/requests/${id}/proposals/${proposalId}`, {
    body,
    token: rig.adminToken,
  });
}

async function putOnboarding(rig: Rig, id: string, body: unknown): Promise<ApiCallResult> {
  return api(rig.server.baseUrl, "PUT", `/api/v1/pilot/requests/${id}/onboarding`, {
    body,
    token: rig.adminToken,
  });
}

async function getProposalDocument(
  rig: Rig,
  id: string,
  proposalId: string,
  query = "",
): Promise<ApiCallResult> {
  const documentPath = `/api/v1/pilot/requests/${id}/proposals/${proposalId}/document`;
  return api(rig.server.baseUrl, "GET", `${documentPath}${query}`, { token: rig.viewerToken });
}

async function exportAudit(rig: Rig, token: string | undefined, query: string): Promise<ApiCallResult> {
  return api(rig.server.baseUrl, "GET", `/api/v1/pilot/audit/export${query}`, token ? { token } : {});
}

/**
 * Raw NDJSON. `api` parses any body that happens to be valid JSON, and a
 * one-line export parses as a single object — which is exactly the format
 * mistake this test is trying to rule out, so read the bytes here instead.
 */
async function exportAuditRaw(
  rig: Rig,
  token: string | undefined,
  query: string,
): Promise<{ status: number; contentType: string; text: string }> {
  const response = await fetch(`${rig.server.baseUrl}/api/v1/pilot/audit/export${query}`, {
    headers: token ? { authorization: `Bearer ${token}` } : {},
  });
  return {
    status: response.status,
    contentType: response.headers.get("content-type") ?? "",
    text: await response.text(),
  };
}

async function retentionPreview(rig: Rig, token: string | undefined): Promise<ApiCallResult> {
  return api(rig.server.baseUrl, "GET", "/api/v1/pilot/retention/preview", token ? { token } : {});
}

async function retentionPurge(rig: Rig, token: string | undefined, body: unknown): Promise<ApiCallResult> {
  return api(rig.server.baseUrl, "POST", "/api/v1/pilot/retention/purge", {
    body,
    ...(token ? { token } : {}),
  });
}

interface DeliveryRunView {
  id: string;
  state: string;
  owner: string;
  outcome: string | null;
  startedAt: string | null;
  endedAt: string | null;
  resumeState: string | null;
  blockedReason: string | null;
  reviewNote: string | null;
  evidenceBundlePath: string | null;
  approval: { decision: string; actor: string; at: string; reason: string } | null;
  evidenceCount: number;
  evidence: Array<{ id: string; path: string; kind: string; recordedBy: string; recordedAt: string }>;
}

async function createDeliveryRun(rig: Rig, id: string, body: unknown = { owner: "Delivery Lead" }): Promise<ApiCallResult> {
  return api(rig.server.baseUrl, "POST", `/api/v1/pilot/requests/${id}/delivery`, {
    body,
    token: rig.adminToken,
  });
}

async function listDeliveryRuns(rig: Rig, id: string, token: string | null = rig.adminToken): Promise<ApiCallResult> {
  return api(rig.server.baseUrl, "GET", `/api/v1/pilot/requests/${id}/delivery`, token ? { token } : {});
}

async function approveDeliveryRun(
  rig: Rig,
  id: string,
  runId: string,
  body: { decision: string; reason: string },
  token?: string,
): Promise<ApiCallResult> {
  return api(rig.server.baseUrl, "POST", `/api/v1/pilot/requests/${id}/delivery/${runId}/approval`, {
    body,
    ...(token ? { token } : { cookie: rig.approverCookie, csrf: rig.approverCsrf }),
  });
}

async function addDeliveryEvidence(
  rig: Rig,
  id: string,
  runId: string,
  body: unknown,
): Promise<ApiCallResult> {
  return api(rig.server.baseUrl, "POST", `/api/v1/pilot/requests/${id}/delivery/${runId}/evidence`, {
    body,
    token: rig.adminToken,
  });
}

async function transitionDeliveryRun(
  rig: Rig,
  id: string,
  runId: string,
  body: unknown,
): Promise<ApiCallResult> {
  return api(rig.server.baseUrl, "POST", `/api/v1/pilot/requests/${id}/delivery/${runId}/transition`, {
    body,
    token: rig.adminToken,
  });
}

/** A pilot request whose proposal is recorded as signed: the delivery gate's premise. */
async function signedRequest(rig: Rig): Promise<{ id: string; publicId: string; proposalId: string }> {
  const created = await createIntake(rig);
  const id = idOf(rig, created.publicId);
  await decideGate(rig, id, { gate: "qualified", decision: "approved", note: "fit confirmed" });
  await moveTo(rig, id, "qualified");
  const proposal = await createProposal(rig, id, PROPOSAL);
  assert.equal(proposal.status, 201, JSON.stringify(proposal.body));
  const proposalId = (proposal.body as { proposal: { id: string } }).proposal.id;
  await moveTo(rig, id, "proposed");
  assert.equal((await setProposalStatus(rig, id, proposalId, { status: "sent", note: "sent externally" })).status, 200);
  assert.equal((await setProposalStatus(rig, id, proposalId, { status: "signed" })).status, 200);
  await decideGate(rig, id, { gate: "signed", decision: "approved", note: "countersigned copy on file" });
  await moveTo(rig, id, "signed");
  return { id, publicId: created.publicId, proposalId };
}

function deliveryRun(body: unknown): DeliveryRunView {
  return (body as { run: DeliveryRunView }).run;
}

function deliveryRuns(body: unknown): DeliveryRunView[] {
  return (body as { runs: DeliveryRunView[] }).runs;
}

function storedRequest(rig: Rig, publicId: string): Record<string, unknown> {
  const row = rig.server.repo.db
    .prepare("SELECT * FROM pilot_requests WHERE public_id = ?")
    .get(publicId) as Record<string, unknown> | undefined;
  assert.ok(row, `no stored row for ${publicId}`);
  return row;
}

async function detail(rig: Rig, id: string): Promise<PilotDetail> {
  const result = await getRequest(rig, id);
  assert.equal(result.status, 200, JSON.stringify(result.body));
  return result.body as PilotDetail;
}

async function moveTo(rig: Rig, id: string, stage: string, note?: string): Promise<void> {
  const result = await transition(rig, id, note === undefined ? { stage } : { stage, note });
  assert.equal(result.status, 200, `transition to ${stage} failed: ${JSON.stringify(result.body)}`);
}

function errorCode(body: unknown): string | undefined {
  if (typeof body !== "object" || body === null) return undefined;
  const error = (body as { error?: { code?: unknown } }).error;
  return typeof error?.code === "string" ? error.code : undefined;
}

describe("pilot intake", () => {
  it("accepts a complete intake, stores it at stage intake and returns an opaque id", async () => {
    const rig = await makeRig();
    try {
      const created = await createIntake(rig);
      assert.equal(created.stage, "intake");
      assert.match(created.publicId, /^[0-9A-Za-z]{24}$/);
      assert.equal(created.statusPath, `/api/v1/pilot/status/${created.publicId}`);

      const row = storedRequest(rig, created.publicId);
      assert.equal(row.consent, 1);
      assert.equal(row.honeypot, "clean");
      assert.equal(row.stage, "intake");
      assert.equal(row.workspace_id, rig.workspaceId);
      assert.ok(typeof row.qualification_json === "string" && (row.qualification_json as string).length > 0);
    } finally {
      await rig.server.close();
    }
  });

  it("rejects incomplete, malformed and unknown input with the field's rule", async () => {
    const rig = await makeRig();
    try {
      const cases: Array<{ overrides: Record<string, unknown>; match: RegExp }> = [
        { overrides: { org: undefined }, match: /Field "org" is required/ },
        { overrides: { contactEmail: "not-an-email" }, match: /valid email/ },
        { overrides: { target: "just-some-words" }, match: /repository|https URL/ },
        { overrides: { target: "https://user:secret@example.com/repo" }, match: /must not embed credentials/ },
        { overrides: { scope: "too short" }, match: /at least 20/ },
        { overrides: { timeline: "someday" }, match: /timeline/ },
        { overrides: { budgetBand: "lots" }, match: /budgetBand/ },
        { overrides: { dataSensitivity: "secret" }, match: /dataSensitivity/ },
        { overrides: { consent: "yes" }, match: /consent/ },
        { overrides: { extraField: "x" }, match: /Unknown field\(s\): extraField/ },
        { overrides: { org: "line\nbreak" }, match: /single line/ },
      ];
      for (const item of cases) {
        const result = await submitIntake(rig, item.overrides);
        assert.equal(result.status, 400, `expected 400 for ${JSON.stringify(item.overrides)}`);
        assert.equal(errorCode(result.body), "invalid_request");
        const message = (result.body as { error: { message: string } }).error.message;
        assert.match(message, item.match);
      }

      const count = rig.server.repo.db.prepare("SELECT COUNT(*) AS total FROM pilot_requests").get() as {
        total: number;
      };
      assert.equal(Number(count.total), 0, "a rejected intake must not be stored");
    } finally {
      await rig.server.close();
    }
  });

  it("stores a tripped honeypot with a decline verdict and refuses to qualify it", async () => {
    const rig = await makeRig();
    try {
      const created = await createIntake(rig, { website: "https://spam.example" });
      const row = storedRequest(rig, created.publicId);
      assert.equal(row.honeypot, "tripped");
      const stored = JSON.parse(row.qualification_json as string) as { band: string; overrides: string[] };
      assert.equal(stored.band, "decline");
      assert.ok(stored.overrides.includes("honeypot_tripped"));

      const id = String(row.id);
      assert.equal((await decideGate(rig, id, { gate: "qualified", decision: "approved", note: "looks fine" })).status, 201);
      const refused = await transition(rig, id, { stage: "qualified" });
      assert.equal(refused.status, 409);
      assert.equal(errorCode(refused.body), "qualification_blocked");
    } finally {
      await rig.server.close();
    }
  });

  it("rate-limits intake per client address", async () => {
    const rig = await makeRig({ intakeLimit: 2 });
    try {
      assert.equal((await submitIntake(rig)).status, 201);
      assert.equal((await submitIntake(rig)).status, 201);
      const third = await submitIntake(rig);
      assert.equal(third.status, 429);
      assert.equal(errorCode(third.body), "rate_limited");
    } finally {
      await rig.server.close();
    }
  });

  it("fails closed with 503 when no pilot workspace is configured", async () => {
    const rig = await makeRig({ configure: false });
    try {
      const intake = await submitIntake(rig);
      assert.equal(intake.status, 503);
      assert.equal(errorCode(intake.body), "pilot_not_configured");

      const list = await listRequests(rig, rig.adminToken);
      assert.equal(list.status, 503);
    } finally {
      await rig.server.close();
    }
  });
});

describe("pilot qualification", () => {
  it("is a pure function: same fields in, byte-identical result out", () => {
    assert.ok(VALID_INTAKE.scope.length >= 200, "fixture must exercise the top scope band");
    const input: QualificationInput = {
      targetKind: "repo",
      scope: VALID_INTAKE.scope,
      dataSensitivity: "internal",
      timeline: "this_quarter",
      budgetBand: "15k_40k",
      honeypot: "clean",
    };
    const first = qualify(input);
    const second = qualify({ ...input });
    assert.deepEqual(first, second);
    assert.equal(first.version, "pilot-qualification/1");
    assert.equal(first.score, 85);
    assert.equal(first.maxScore, 95);
    assert.equal(first.band, "accept");
    assert.deepEqual(
      first.factors.map((factor) => [factor.field, factor.points]),
      [
        ["budgetBand", 25],
        ["timeline", 20],
        ["dataSensitivity", 15],
        ["scope", 15],
        ["targetKind", 10],
      ],
    );
  });

  it("maps scores to the documented thresholds", () => {
    const base: QualificationInput = {
      targetKind: "url",
      scope: "short scope",
      dataSensitivity: "confidential",
      timeline: "next_quarter",
      budgetBand: "5k_15k",
      honeypot: "clean",
    };
    const review = qualify(base); // 15 + 10 + 10 + 5 + 5 = 45
    assert.equal(review.score, 45);
    assert.equal(review.band, "review");

    const decline = qualify({ ...base, budgetBand: "under_5k", timeline: "exploring", dataSensitivity: "public" });
    assert.equal(decline.score, 25); // 0 + 0 + 15 + 5 + 5
    assert.equal(decline.band, "decline");
    assert.deepEqual(decline.overrides, ["below_review_threshold"]);
  });

  it("never auto-accepts regulated data and stores the override", async () => {
    const rig = await makeRig();
    try {
      const created = await createIntake(rig, { dataSensitivity: "regulated" });
      const row = storedRequest(rig, created.publicId);
      const stored = JSON.parse(row.qualification_json as string) as {
        band: string;
        score: number;
        overrides: string[];
      };
      assert.equal(stored.score, 75);
      assert.equal(stored.band, "review");
      assert.deepEqual(stored.overrides, ["regulated_data_requires_review"]);
    } finally {
      await rig.server.close();
    }
  });

  it("stores the same score through two independent servers", async () => {
    const a = await makeRig();
    const b = await makeRig();
    try {
      const first = await createIntake(a);
      const second = await createIntake(b);
      const left = JSON.parse(storedRequest(a, first.publicId).qualification_json as string);
      const right = JSON.parse(storedRequest(b, second.publicId).qualification_json as string);
      assert.deepEqual(left, right);
    } finally {
      await a.server.close();
      await b.server.close();
    }
  });
});

describe("pilot access control", () => {
  it("requires a credential and the pilot workspace; a viewer reads, an outsider cannot", async () => {
    const rig = await makeRig();
    try {
      // A second tenant on the same deployment: its admin is not the pilot admin.
      const outsider = await registerUser(rig.server, "outsider@pilot.test", { name: "Outsider" });
      const otherWorkspace = await createWorkspace(rig.server, outsider, "Other Pipeline");
      const otherAdmin = await mintTokenOrFail(rig.server, outsider, otherWorkspace.id, "other admin", "admin");

      const anonymous = await api(rig.server.baseUrl, "GET", "/api/v1/pilot/requests");
      assert.equal(anonymous.status, 401);

      // Read-only means visible: a viewer may see the queue but may not write.
      const viewer = await api(rig.server.baseUrl, "GET", "/api/v1/pilot/requests", { token: rig.viewerToken });
      assert.equal(viewer.status, 200);
      assert.ok(Array.isArray((viewer.body as { requests: unknown[] }).requests));

      const foreign = await api(rig.server.baseUrl, "GET", "/api/v1/pilot/requests", { token: otherAdmin.token });
      assert.equal(foreign.status, 403);

      const admin = await api(rig.server.baseUrl, "GET", "/api/v1/pilot/requests", { token: rig.adminToken });
      assert.equal(admin.status, 200);
      assert.ok(Array.isArray((admin.body as { requests: unknown[] }).requests));
      assert.equal((admin.body as { nextCursor: string | null }).nextCursor, null);
    } finally {
      await rig.server.close();
    }
  });

  it("lets owner and admin move a stage and refuses a viewer, an approver and an outsider", async () => {
    const rig = await makeRig();
    try {
      const first = await createIntake(rig);
      const firstId = String(storedRequest(rig, first.publicId).id);
      await decideGate(rig, firstId, { gate: "qualified", decision: "approved", note: "fit" });

      const viewerMove = await transition(rig, firstId, { stage: "qualified" }, rig.viewerToken);
      assert.equal(viewerMove.status, 403);
      const approverMove = await transition(rig, firstId, { stage: "qualified" }, rig.approverToken);
      assert.equal(approverMove.status, 403);

      const ownerMove = await transition(rig, firstId, { stage: "qualified" }, rig.ownerToken);
      assert.equal(ownerMove.status, 200);

      const second = await createIntake(rig);
      const secondId = String(storedRequest(rig, second.publicId).id);
      await decideGate(rig, secondId, { gate: "qualified", decision: "approved", note: "fit" });
      assert.equal((await transition(rig, secondId, { stage: "qualified" }, rig.adminToken)).status, 200);

      // A viewer cannot use any other write path either.
      const created = await createIntake(rig);
      const createdId = String(storedRequest(rig, created.publicId).id);
      const viewerProposal = await api(rig.server.baseUrl, "POST", `/api/v1/pilot/requests/${createdId}/proposals`, {
        body: PROPOSAL,
        token: rig.viewerToken,
      });
      assert.equal(viewerProposal.status, 403);
      const viewerApproval = await api(rig.server.baseUrl, "POST", `/api/v1/pilot/requests/${createdId}/approvals`, {
        body: { gate: "qualified", decision: "approved", note: "viewer cannot decide" },
        token: rig.viewerToken,
      });
      assert.equal(viewerApproval.status, 403);
    } finally {
      await rig.server.close();
    }
  });

  it("rejects a cookie mutation without the CSRF token", async () => {
    const rig = await makeRig();
    try {
      const created = await createIntake(rig);
      const id = String(storedRequest(rig, created.publicId).id);
      const result = await api(rig.server.baseUrl, "POST", `/api/v1/pilot/requests/${id}/approvals`, {
        body: { gate: "qualified", decision: "approved", note: "ok" },
        cookie: rig.ownerCookie,
      });
      assert.equal(result.status, 403);
      assert.match(JSON.stringify(result.body), /CSRF/);
    } finally {
      await rig.server.close();
    }
  });

  it("lets an approver record a gate decision but not move the request", async () => {
    const rig = await makeRig();
    try {
      const created = await createIntake(rig);
      const id = String(storedRequest(rig, created.publicId).id);
      assert.equal((await decideGate(rig, id, { gate: "qualified", decision: "approved", note: "fit confirmed" })).status, 201);

      const move = await transition(rig, id, { stage: "qualified" }, rig.approverToken);
      assert.equal(move.status, 403);
    } finally {
      await rig.server.close();
    }
  });
});

describe("pilot gates and transitions", () => {
  it("refuses an unapproved, a refused and a duplicate gate", async () => {
    const rig = await makeRig();
    try {
      const created = await createIntake(rig);
      const id = String(storedRequest(rig, created.publicId).id);

      const missing = await transition(rig, id, { stage: "qualified" });
      assert.equal(missing.status, 409);
      assert.equal(errorCode(missing.body), "approval_required");

      const refusedGate = await decideGate(rig, id, {
        gate: "qualified",
        decision: "refused",
        note: "not a fit for this quarter",
      });
      assert.equal(refusedGate.status, 201);
      const refusedMove = await transition(rig, id, { stage: "qualified" });
      assert.equal(refusedMove.status, 409);
      assert.equal(errorCode(refusedMove.body), "approval_refused");

      const duplicate = await decideGate(rig, id, {
        gate: "qualified",
        decision: "approved",
        note: "changed my mind",
      });
      assert.equal(duplicate.status, 409);
      assert.equal(errorCode(duplicate.body), "gate_already_decided");
    } finally {
      await rig.server.close();
    }
  });

  it("requires a note to refuse a gate", async () => {
    const rig = await makeRig();
    try {
      const created = await createIntake(rig);
      const id = String(storedRequest(rig, created.publicId).id);
      const result = await decideGate(rig, id, { gate: "qualified", decision: "refused" });
      assert.equal(result.status, 400);
      assert.match(JSON.stringify(result.body), /note/);
    } finally {
      await rig.server.close();
    }
  });

  it("refuses skipped, backward, repeated and post-close transitions", async () => {
    const rig = await makeRig();
    try {
      const created = await createIntake(rig);
      const id = String(storedRequest(rig, created.publicId).id);

      const skipped = await transition(rig, id, { stage: "proposed" });
      assert.equal(skipped.status, 409);
      assert.equal(errorCode(skipped.body), "illegal_transition");

      const backwards = await transition(rig, id, { stage: "intake" });
      assert.equal(backwards.status, 409);
      assert.equal(errorCode(backwards.body), "illegal_transition");

      await decideGate(rig, id, { gate: "qualified", decision: "approved", note: "fit" });
      await moveTo(rig, id, "qualified");

      const repeated = await transition(rig, id, { stage: "qualified" });
      assert.equal(repeated.status, 409);
      assert.equal(errorCode(repeated.body), "illegal_transition");

      const closed = await transition(rig, id, { stage: "closed", note: "prospect paused hiring" });
      assert.equal(closed.status, 200);

      const afterClose = await transition(rig, id, { stage: "proposed" });
      assert.equal(afterClose.status, 409);
      assert.equal(errorCode(afterClose.body), "illegal_transition");
    } finally {
      await rig.server.close();
    }
  });

  it("refuses an approval for a gate already behind the request", async () => {
    const rig = await makeRig();
    try {
      const created = await createIntake(rig);
      const id = String(storedRequest(rig, created.publicId).id);
      await decideGate(rig, id, { gate: "qualified", decision: "approved", note: "fit" });
      await moveTo(rig, id, "qualified");
      await moveTo(rig, id, "proposed");

      const late = await decideGate(rig, id, { gate: "qualified", decision: "approved", note: "again" });
      assert.equal(late.status, 409);
      assert.equal(errorCode(late.body), "gate_not_applicable");
    } finally {
      await rig.server.close();
    }
  });

  it("refuses to qualify a request whose band is not accept", async () => {
    const rig = await makeRig();
    try {
      const created = await createIntake(rig, {
        budgetBand: "under_5k",
        timeline: "exploring",
        dataSensitivity: "public",
        target: "https://example.com/some/repo",
        scope: "short scope that scores badly",
      });
      const id = String(storedRequest(rig, created.publicId).id);
      await decideGate(rig, id, { gate: "qualified", decision: "approved", note: "let a human try" });
      const result = await transition(rig, id, { stage: "qualified" });
      assert.equal(result.status, 409);
      assert.equal(errorCode(result.body), "qualification_blocked");
    } finally {
      await rig.server.close();
    }
  });
});

describe("pilot proposal, signature handoff and delivery", () => {
  it("walks the whole lifecycle with a human gate on every irreversible step", async () => {
    const rig = await makeRig();
    try {
      const created = await createIntake(rig);
      const id = String(storedRequest(rig, created.publicId).id);

      // A proposal cannot exist before qualification.
      const early = await createProposal(rig, id, PROPOSAL);
      assert.equal(early.status, 409);
      assert.equal(errorCode(early.body), "proposal_not_open");

      assert.equal((await decideGate(rig, id, { gate: "qualified", decision: "approved", note: "fit confirmed" })).status, 201);
      await moveTo(rig, id, "qualified");

      const proposal = await createProposal(rig, id, PROPOSAL);
      assert.equal(proposal.status, 201, JSON.stringify(proposal.body));
      const proposalId = (proposal.body as { proposal: { id: string; status: string } }).proposal.id;
      assert.equal((proposal.body as { proposal: { status: string } }).proposal.status, "draft");

      await moveTo(rig, id, "proposed");

      const skipSent = await setProposalStatus(rig, id, proposalId, { status: "signed" });
      assert.equal(skipSent.status, 409);
      assert.equal(errorCode(skipSent.body), "illegal_proposal_status");

      const sent = await setProposalStatus(rig, id, proposalId, {
        status: "sent",
        note: "emailed by the operator, recorded here",
      });
      assert.equal(sent.status, 200);
      const sentBody = sent.body as {
        proposal: { sentAt: string | null };
        signature: { required: boolean; documentRef: string } | null;
      };
      assert.ok(sentBody.proposal.sentAt);
      assert.equal(sentBody.signature?.required, true);
      assert.equal(sentBody.signature?.documentRef, PROPOSAL.documentRef);

      // The document being sent is not the same fact as a signature or a gate.
      const noGate = await transition(rig, id, { stage: "signed" });
      assert.equal(noGate.status, 409);
      assert.equal(errorCode(noGate.body), "approval_required");

      assert.equal((await setProposalStatus(rig, id, proposalId, { status: "signed" })).status, 200);
      assert.equal((await decideGate(rig, id, { gate: "signed", decision: "approved", note: "countersigned copy on file" })).status, 201);
      await moveTo(rig, id, "signed");

      const emptyPatch = await putOnboarding(rig, id, {});
      assert.equal(emptyPatch.status, 400);

      const partial = await putOnboarding(rig, id, { kickoffDone: true });
      assert.equal(partial.status, 200);
      assert.equal((partial.body as { onboarding: { complete: boolean } }).onboarding.complete, false);

      assert.equal((await decideGate(rig, id, { gate: "running", decision: "approved", note: "delivery window agreed" })).status, 201);
      await moveTo(rig, id, "onboarding");
      const blocked = await transition(rig, id, { stage: "running" });
      assert.equal(blocked.status, 409);
      assert.equal(errorCode(blocked.body), "onboarding_incomplete");

      const checklist = await putOnboarding(rig, id, {
        accessDone: true,
        dataHandlingDone: true,
        successCriteria: "Every release job has a signed trace the auditor accepts",
        owner: "Pilot Owner",
      });
      assert.equal(checklist.status, 200);
      assert.equal((checklist.body as { onboarding: { complete: boolean } }).onboarding.complete, true);

      await moveTo(rig, id, "running");
      await moveTo(rig, id, "review");

      const noReason = await transition(rig, id, { stage: "closed" });
      assert.equal(noReason.status, 409);
      assert.equal(errorCode(noReason.body), "note_required");
      await moveTo(rig, id, "closed", "delivered and signed off");

      const record = await detail(rig, id);
      assert.equal(record.request.stage, "closed");
      assert.equal(record.qualification?.band, "accept");
      assert.equal(record.proposal?.status, "signed");
      assert.equal(record.onboarding?.complete, true);
      assert.deepEqual(
        record.approvals.map((approval) => `${approval.gate}:${approval.decision}`),
        ["qualified:approved", "signed:approved", "running:approved"],
      );
      const types = record.events.map((event) => event.type);
      for (const required of [
        "intake.received",
        "gate.decided",
        "stage.changed",
        "proposal.created",
        "proposal.status",
        "onboarding.updated",
      ]) {
        assert.ok(types.includes(required), `audit is missing ${required}`);
      }
    } finally {
      await rig.server.close();
    }
  });

  it("lets a declined proposal be re-issued only while the request is proposed", async () => {
    const rig = await makeRig();
    try {
      const created = await createIntake(rig);
      const id = String(storedRequest(rig, created.publicId).id);
      await decideGate(rig, id, { gate: "qualified", decision: "approved", note: "fit" });
      await moveTo(rig, id, "qualified");
      const first = await createProposal(rig, id, PROPOSAL);
      const firstId = (first.body as { proposal: { id: string } }).proposal.id;
      await moveTo(rig, id, "proposed");

      const noNote = await setProposalStatus(rig, id, firstId, { status: "declined" });
      assert.equal(noNote.status, 400);
      const declined = await setProposalStatus(rig, id, firstId, { status: "declined", note: "price too high" });
      assert.equal(declined.status, 200);
      assert.equal(
        (declined.body as { signature: unknown }).signature,
        null,
        "a declined proposal offers no signature handoff",
      );

      const afterDecline = await setProposalStatus(rig, id, firstId, { status: "sent" });
      assert.equal(afterDecline.status, 409);

      const reissued = await createProposal(rig, id, { ...PROPOSAL, priceBand: "5k_15k" });
      assert.equal(reissued.status, 201);
      assert.equal((reissued.body as { proposal: { version: number } }).proposal.version, 2);

      const missing = await setProposalStatus(rig, id, "ppo_missing", { status: "sent" });
      assert.equal(missing.status, 404);
    } finally {
      await rig.server.close();
    }
  });

  it("refuses onboarding before the pilot is signed", async () => {
    const rig = await makeRig();
    try {
      const created = await createIntake(rig);
      const id = String(storedRequest(rig, created.publicId).id);
      const closed = await putOnboarding(rig, id, { kickoffDone: true });
      assert.equal(closed.status, 409);
      assert.equal(errorCode(closed.body), "onboarding_not_open");
    } finally {
      await rig.server.close();
    }
  });
});

describe("pilot public status", () => {
  it("returns the requester's own data and nothing an operator typed", async () => {
    const rig = await makeRig();
    try {
      const created = await createIntake(rig);
      const id = String(storedRequest(rig, created.publicId).id);
      await decideGate(rig, id, { gate: "qualified", decision: "approved", note: "fit" });
      await moveTo(rig, id, "qualified");
      const proposal = await createProposal(rig, id, PROPOSAL);
      const proposalId = (proposal.body as { proposal: { id: string } }).proposal.id;
      await moveTo(rig, id, "proposed");
      await setProposalStatus(rig, id, proposalId, { status: "sent" });

      const result = await getStatus(rig, created.publicId);
      assert.equal(result.status, 200);
      assert.equal(result.headers.get("x-robots-tag"), "noindex, nofollow");

      const body = (result.body as { request: Record<string, unknown> }).request;
      assert.equal(body.stage, "proposed");
      assert.equal(body.org, VALID_INTAKE.org);
      assert.equal(body.contactEmail, VALID_INTAKE.contactEmail);
      assert.equal((body.qualification as { band: string }).band, "accept");
      assert.equal((body.signature as { required: boolean }).required, true);

      const serialized = JSON.stringify(result.body);
      for (const secret of [
        rig.workspaceId,
        "approver@pilot.test",
        "honeypot",
        "factors",
        "approverEmail",
        "approvals",
        "workspaceId",
        id,
      ]) {
        assert.ok(!serialized.includes(secret), `public status leaks ${secret}`);
      }
      assert.equal("publicId" in body, true);
      assert.equal("id" in body, false);
    } finally {
      await rig.server.close();
    }
  });

  it("answers an unknown or malformed id with 404", async () => {
    const rig = await makeRig();
    try {
      const unknown = await getStatus(rig, "AAAAAAAAAAAAAAAAAAAAAAAA");
      assert.equal(unknown.status, 404);
      const malformed = await getStatus(rig, "short");
      assert.equal(malformed.status, 404);
    } finally {
      await rig.server.close();
    }
  });
});

describe("pilot admin queue", () => {
  it("filters by stage and by the stored qualification band", async () => {
    const rig = await makeRig();
    try {
      const accepted = await createIntake(rig);
      await createIntake(rig, {
        budgetBand: "under_5k",
        timeline: "exploring",
        dataSensitivity: "public",
        target: "https://example.com/low",
        scope: "short scope that scores badly",
      });

      const intakeOnly = await listRequests(rig, rig.adminToken, "?stage=intake");
      assert.equal(intakeOnly.status, 200);
      assert.equal((intakeOnly.body as { requests: unknown[] }).requests.length, 2);

      const declined = await listRequests(rig, rig.adminToken, "?band=decline");
      assert.equal(declined.status, 200);
      const rows = (declined.body as { requests: Array<{ publicId: string; band: string }> }).requests;
      assert.equal(rows.length, 1);
      assert.equal(rows[0]?.band, "decline");
      assert.notEqual(rows[0]?.publicId, accepted.publicId);

      const badStage = await listRequests(rig, rig.adminToken, "?stage=nowhere");
      assert.equal(badStage.status, 400);
      const badBand = await listRequests(rig, rig.adminToken, "?band=maybe");
      assert.equal(badBand.status, 400);
      const badLimit = await listRequests(rig, rig.adminToken, "?limit=zero");
      assert.equal(badLimit.status, 400);
    } finally {
      await rig.server.close();
    }
  });
});

describe("pilot intake idempotency", () => {
  const KEY = "pilot-replay-0001";

  it("returns the original request for a replay and stores it only once", async () => {
    const rig = await makeRig();
    try {
      const first = await submitIntake(rig, {}, { "idempotency-key": KEY });
      assert.equal(first.status, 201);
      const firstBody = (first.body as { request: CreatedIntake }).request;

      const replay = await submitIntake(rig, {}, { "idempotency-key": KEY });
      assert.equal(replay.status, 200);
      assert.equal(replay.headers.get("idempotent-replay"), "true");
      const replayBody = (replay.body as { request: CreatedIntake }).request;
      assert.equal(replayBody.publicId, firstBody.publicId);
      assert.equal(replayBody.createdAt, firstBody.createdAt);

      // The body is irrelevant to a replay: the key names the original request.
      const withDifferentBody = await submitIntake(
        rig,
        { org: "A Different Org", contactEmail: "other@acme.example" },
        { "idempotency-key": KEY },
      );
      assert.equal(withDifferentBody.status, 200);
      assert.equal((withDifferentBody.body as { request: CreatedIntake }).request.publicId, firstBody.publicId);
      assert.equal(String(storedRequest(rig, firstBody.publicId).org), VALID_INTAKE.org);

      const count = rig.server.repo.db.prepare("SELECT COUNT(*) AS total FROM pilot_requests").get() as {
        total: number;
      };
      assert.equal(Number(count.total), 1, "a replay must not insert a second row");
      const events = rig.server.repo.db
        .prepare("SELECT COUNT(*) AS total FROM pilot_events WHERE type = 'intake.received'")
        .get() as { total: number };
      assert.equal(Number(events.total), 1, "a replay must not append a second audit row");
    } finally {
      await rig.server.close();
    }
  });

  it("stores only the key hash and still creates two rows when no key is sent", async () => {
    const rig = await makeRig();
    try {
      const rawKey = "visible-secret-key-123456";
      assert.equal((await submitIntake(rig, {}, { "idempotency-key": rawKey })).status, 201);
      const withoutKeyA = await createIntake(rig);
      const withoutKeyB = await createIntake(rig);
      assert.notEqual(withoutKeyA.publicId, withoutKeyB.publicId, "a missing key is not deduplicated");

      const markers = rig.server.repo.db
        .prepare("SELECT workspace_id, key_hash FROM pilot_intake_idempotency")
        .all() as Array<{ workspace_id: string; key_hash: string }>;
      assert.equal(markers.length, 1);
      assert.match(markers[0]?.key_hash ?? "", /^[0-9a-f]{64}$/);
      assert.equal(markers[0]?.workspace_id, rig.workspaceId);
      assert.ok(!JSON.stringify(markers).includes(rawKey), "the raw idempotency key must not be stored");
    } finally {
      await rig.server.close();
    }
  });

  it("rejects a malformed Idempotency-Key without storing anything", async () => {
    const rig = await makeRig();
    try {
      const tooShort = await submitIntake(rig, {}, { "idempotency-key": "short" });
      assert.equal(tooShort.status, 400);
      assert.equal(errorCode(tooShort.body), "invalid_request");

      const withSpace = await submitIntake(rig, {}, { "idempotency-key": "has a space in it" });
      assert.equal(withSpace.status, 400);

      const count = rig.server.repo.db.prepare("SELECT COUNT(*) AS total FROM pilot_requests").get() as {
        total: number;
      };
      assert.equal(Number(count.total), 0);
    } finally {
      await rig.server.close();
    }
  });
});

describe("pilot intake rate limits", () => {
  it("limits a repeated contact email and the 429 carries no PII", async () => {
    const rig = await makeRig({ intakeLimit: 1_000, intakeEmailLimit: 2 });
    try {
      assert.equal((await submitIntake(rig)).status, 201);
      assert.equal((await submitIntake(rig)).status, 201);
      const third = await submitIntake(rig);
      assert.equal(third.status, 429);
      assert.equal(errorCode(third.body), "rate_limited");
      const serialized = JSON.stringify(third.body);
      assert.ok(!serialized.includes(VALID_INTAKE.contactEmail), "429 must not echo the email");
      assert.ok(!serialized.includes("127.0.0.1"), "429 must not echo the client address");

      const count = rig.server.repo.db.prepare("SELECT COUNT(*) AS total FROM pilot_requests").get() as {
        total: number;
      };
      assert.equal(Number(count.total), 2, "a rejected submission is not stored");
    } finally {
      await rig.server.close();
    }
  });

  it("limits one client address across different contacts", async () => {
    const rig = await makeRig({ intakeLimit: 2, intakeEmailLimit: 1_000 });
    try {
      assert.equal((await submitIntake(rig, { contactEmail: "first@acme.example" })).status, 201);
      assert.equal((await submitIntake(rig, { contactEmail: "second@acme.example" })).status, 201);
      const third = await submitIntake(rig, { contactEmail: "third@acme.example" });
      assert.equal(third.status, 429);
      assert.equal(errorCode(third.body), "rate_limited");
    } finally {
      await rig.server.close();
    }
  });
});

describe("pilot schema migration", () => {
  it("re-applies cleanly, keeps the stored rows and has the queue indexes", async () => {
    const rig = await makeRig();
    try {
      const created = await createIntake(rig);
      const db = rig.server.repo.db;
      const versionBefore = (db.prepare("PRAGMA user_version").get() as { user_version?: number }).user_version;

      const pilotSql = MIGRATIONS.find((sql) => sql.includes("CREATE TABLE IF NOT EXISTS pilot_requests"));
      assert.ok(pilotSql, "the pilot migration must exist");

      // Both the versioned runner and the pilot block itself are safe to repeat.
      migrate(db);
      db.exec(pilotSql);

      const versionAfter = (db.prepare("PRAGMA user_version").get() as { user_version?: number }).user_version;
      assert.equal(versionAfter, versionBefore);
      const count = db.prepare("SELECT COUNT(*) AS total FROM pilot_requests").get() as { total: number };
      assert.equal(Number(count.total), 1, "re-running the migration must not touch rows");
      assert.equal(String(storedRequest(rig, created.publicId).public_id), created.publicId);

      const indexes = db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'pilot_requests'")
        .all() as Array<{ name: string }>;
      const names = indexes.map((row) => row.name);
      for (const required of [
        "pilot_requests_stage_idx",
        "pilot_requests_email_idx",
        "pilot_requests_queue_idx",
        "pilot_requests_band_idx",
      ]) {
        assert.ok(names.includes(required), `missing index ${required}`);
      }

      const trigger = db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND name = 'pilot_events_no_update'")
        .get();
      assert.ok(trigger, "the audit table needs an append-only trigger");
    } finally {
      await rig.server.close();
    }
  });
});

describe("pilot stage audit", () => {
  it("records who, when, from, to and the reason, and refuses to rewrite the row", async () => {
    const rig = await makeRig();
    try {
      const created = await createIntake(rig);
      const id = String(storedRequest(rig, created.publicId).id);
      const reason = "human approved the fit";
      assert.equal((await decideGate(rig, id, { gate: "qualified", decision: "approved", note: "fit" })).status, 201);
      await moveTo(rig, id, "qualified", reason);

      const row = rig.server.repo.db
        .prepare(
          "SELECT id, actor, detail_json, created_at FROM pilot_events WHERE request_id = ? AND type = 'stage.changed' ORDER BY rowid DESC LIMIT 1",
        )
        .get(id) as Record<string, unknown> | undefined;
      assert.ok(row, "a stage move must write an audit row");
      const detail = JSON.parse(String(row.detail_json)) as Record<string, unknown>;
      assert.equal(detail.from, "intake");
      assert.equal(detail.to, "qualified");
      assert.equal(detail.reason, reason);
      assert.equal(row.actor, rig.ownerId);
      assert.ok(typeof row.created_at === "string" && row.created_at.length > 0);

      const serialized = JSON.stringify(row);
      assert.ok(!serialized.includes(rig.adminToken), "the audit must not contain the credential");
      assert.ok(!serialized.includes(VALID_INTAKE.contactEmail), "the audit must not contain contact PII");

      assert.throws(
        () =>
          rig.server.repo.db
            .prepare("UPDATE pilot_events SET actor = 'someone-else' WHERE id = ?")
            .run(String(row.id)),
        /append-only/,
        "the audit row must not be rewritable",
      );
    } finally {
      await rig.server.close();
    }
  });
});

describe("pilot admin queue pagination", () => {
  it("pages with a cursor in a stable order and refuses an offset scan", async () => {
    const rig = await makeRig();
    try {
      const created: string[] = [];
      for (let i = 0; i < 5; i += 1) {
        created.push((await createIntake(rig, { org: `Pilot Org ${i}` })).publicId);
      }

      const seen: string[] = [];
      let cursor: string | null = null;
      let pages = 0;
      do {
        const query = `?limit=2${cursor ? `&cursor=${cursor}` : ""}`;
        const page = await listRequests(rig, rig.adminToken, query);
        assert.equal(page.status, 200);
        const body = page.body as { requests: Array<{ publicId: string }>; nextCursor: string | null };

        if (pages === 0) {
          const again = await listRequests(rig, rig.adminToken, query);
          assert.deepEqual(
            (again.body as { requests: Array<{ publicId: string }> }).requests.map((row) => row.publicId),
            body.requests.map((row) => row.publicId),
            "the first page must be stable across reads",
          );
        }

        seen.push(...body.requests.map((row) => row.publicId));
        cursor = body.nextCursor;
        pages += 1;
        assert.ok(pages <= 6, "cursor pagination must terminate");
      } while (cursor);

      assert.equal(seen.length, 5);
      assert.equal(new Set(seen).size, 5, "a page boundary must not repeat or drop a row");
      assert.deepEqual(seen, [...created].reverse(), "newest first, then rowid descending");

      const offset = await listRequests(rig, rig.adminToken, "?offset=2");
      assert.equal(offset.status, 400);
      assert.match(JSON.stringify(offset.body), /cursor/);

      const malformed = await listRequests(rig, rig.adminToken, "?cursor=not-a-cursor!");
      assert.equal(malformed.status, 400);
      assert.equal(errorCode(malformed.body), "invalid_request");
    } finally {
      await rig.server.close();
    }
  });
});

describe("pilot audit export", () => {
  it("streams stage transitions as JSONL for the range with no contact PII and no secret", async () => {
    const rig = await makeRig();
    try {
      const created = await createIntake(rig);
      const id = String(storedRequest(rig, created.publicId).id);
      await decideGate(rig, id, { gate: "qualified", decision: "approved", note: "fit" });
      await moveTo(rig, id, "qualified", "human approved the fit");

      const from = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);
      const to = new Date().toISOString().slice(0, 10);
      const result = await exportAuditRaw(rig, rig.adminToken, `?from=${from}&to=${to}`);
      assert.equal(result.status, 200);
      assert.match(result.contentType, /application\/x-ndjson/);

      const lines = result.text.trim().split("\n");
      assert.equal(lines.length, 1);
      const entry = JSON.parse(lines[0] as string) as Record<string, unknown>;
      assert.equal(entry.from, "intake");
      assert.equal(entry.to, "qualified");
      assert.equal(entry.reason, "human approved the fit");
      assert.equal(entry.actor, rig.ownerId);
      assert.equal(entry.publicId, created.publicId);
      assert.equal(entry.requestId, id);
      assert.equal(typeof entry.createdAt, "string");

      const serialized = result.text;
      for (const forbidden of [VALID_INTAKE.contactEmail, VALID_INTAKE.contactName, rig.adminToken, rig.workspaceId]) {
        assert.ok(!serialized.includes(forbidden), `the export leaks ${forbidden}`);
      }
    } finally {
      await rig.server.close();
    }
  });

  it("filters by date, refuses a bad or unbounded range and is admin-only", async () => {
    const rig = await makeRig();
    try {
      const created = await createIntake(rig);
      const id = String(storedRequest(rig, created.publicId).id);
      await decideGate(rig, id, { gate: "qualified", decision: "approved", note: "fit" });
      await moveTo(rig, id, "qualified");

      // A range that predates every row is empty, not an error.
      const empty = await exportAudit(rig, rig.adminToken, "?from=2020-01-01&to=2020-01-02");
      assert.equal(empty.status, 200);
      assert.equal(empty.body === undefined || empty.body === "", true, "an empty range is an empty body");
      assert.equal((await exportAudit(rig, rig.adminToken, "?from=2020-01-01")).status, 400);
      assert.equal((await exportAudit(rig, rig.adminToken, "?from=yesterday&to=today")).status, 400);
      assert.equal((await exportAudit(rig, rig.adminToken, "?from=2026-12-05&to=2026-12-04")).status, 400);
      assert.equal((await exportAudit(rig, rig.adminToken, "?from=2020-01-01&to=2021-06-01")).status, 400);

      const anonymous = await api(rig.server.baseUrl, "GET", "/api/v1/pilot/audit/export?from=2020-01-01&to=2020-01-02");
      assert.equal(anonymous.status, 401);
      assert.equal((await exportAudit(rig, rig.viewerToken, "?from=2020-01-01&to=2020-01-02")).status, 403);
      assert.equal((await exportAudit(rig, rig.approverToken, "?from=2020-01-01&to=2020-01-02")).status, 403);
      assert.equal((await exportAudit(rig, rig.ownerToken, "?from=2020-01-01&to=2020-01-02")).status, 200);
    } finally {
      await rig.server.close();
    }
  });
});

describe("pilot retention", () => {
  /** Age a request past the window without pretending a human closed it. */
  function closeAndAge(rig: Rig, publicId: string, ageMs: number): void {
    const row = storedRequest(rig, publicId);
    const at = new Date(Date.now() - ageMs).toISOString();
    rig.server.repo.db
      .prepare("UPDATE pilot_requests SET stage = 'closed', updated_at = ? WHERE id = ?")
      .run(at, String(row.id));
  }

  it("counts a dry run without deleting, then purges under the previewed cutoff and records it", async () => {
    const rig = await makeRig({ retentionDays: 30 });
    try {
      const created = await createIntake(rig);
      const id = String(storedRequest(rig, created.publicId).id);
      closeAndAge(rig, created.publicId, 40 * 86_400_000);

      const preview = await retentionPreview(rig, rig.adminToken);
      assert.equal(preview.status, 200);
      const view = preview.body as {
        dryRun: boolean;
        days: number;
        cutoff: string;
        eligible: number;
        includesAudit: boolean;
      };
      assert.equal(view.dryRun, true);
      assert.equal(view.days, 30);
      assert.equal(view.eligible, 1);
      assert.equal(view.includesAudit, true);

      // The dry run is a read: the request is still there.
      const still = rig.server.repo.db
        .prepare("SELECT COUNT(*) AS total FROM pilot_requests WHERE id = ?")
        .get(id) as { total: number };
      assert.equal(Number(still.total), 1, "a dry run must not delete");

      assert.equal((await retentionPurge(rig, rig.adminToken, { cutoff: view.cutoff })).status, 400);
      assert.equal(
        (await retentionPurge(rig, rig.adminToken, { confirm: true, cutoff: new Date(Date.now() + 86_400_000).toISOString() }))
          .status,
        400,
        "a cutoff newer than the configured window is refused",
      );

      const purged = await retentionPurge(rig, rig.adminToken, { confirm: true, cutoff: view.cutoff });
      assert.equal(purged.status, 200);
      const purgeBody = purged.body as { deleted: number; remaining: number; runId: string | null; cutoff: string };
      assert.equal(purgeBody.deleted, 1);
      assert.equal(purgeBody.remaining, 0);
      assert.equal(purgeBody.cutoff, view.cutoff);
      assert.ok(purgeBody.runId, "a non-empty purge must be recorded");

      const afterDry = rig.server.repo.db
        .prepare("SELECT COUNT(*) AS total FROM pilot_requests WHERE id = ?")
        .get(id) as { total: number };
      assert.equal(Number(afterDry.total), 0, "the purge removed the closed request");

      const events = rig.server.repo.db
        .prepare("SELECT COUNT(*) AS total FROM pilot_events WHERE request_id = ?")
        .get(id) as { total: number };
      assert.equal(Number(events.total), 0, "the audit trail went with the request");

      const runs = rig.server.repo.db
        .prepare("SELECT cutoff, deleted, actor FROM pilot_retention_runs")
        .all() as Array<{ cutoff: string; deleted: number; actor: string }>;
      assert.equal(runs.length, 1);
      assert.equal(runs[0]?.cutoff, view.cutoff);
      assert.equal(Number(runs[0]?.deleted), 1);
      assert.equal(runs[0]?.actor, rig.ownerId);
    } finally {
      await rig.server.close();
    }
  });

  it("never counts an old but open request, and is admin-only", async () => {
    const rig = await makeRig({ retentionDays: 30 });
    try {
      const created = await createIntake(rig);
      const id = String(storedRequest(rig, created.publicId).id);
      rig.server.repo.db
        .prepare("UPDATE pilot_requests SET updated_at = ? WHERE id = ?")
        .run(new Date(Date.now() - 400 * 86_400_000).toISOString(), id);

      const preview = await retentionPreview(rig, rig.adminToken);
      assert.equal(preview.status, 200);
      const view = preview.body as { eligible: number; cutoff: string };
      assert.equal(view.eligible, 0, "an open request is never eligible, however old");

      const purged = await retentionPurge(rig, rig.adminToken, { confirm: true, cutoff: view.cutoff });
      assert.equal(purged.status, 200);
      assert.equal((purged.body as { deleted: number }).deleted, 0, "nothing was deleted");
      const count = rig.server.repo.db.prepare("SELECT COUNT(*) AS total FROM pilot_requests").get() as {
        total: number;
      };
      assert.equal(Number(count.total), 1);

      const anonymous = await api(rig.server.baseUrl, "GET", "/api/v1/pilot/retention/preview");
      assert.equal(anonymous.status, 401);
      assert.equal((await retentionPreview(rig, rig.viewerToken)).status, 403);
      assert.equal((await retentionPreview(rig, rig.approverToken)).status, 403);
      const viewerPurge = await api(rig.server.baseUrl, "POST", "/api/v1/pilot/retention/purge", {
        body: { confirm: true, cutoff: view.cutoff },
        token: rig.viewerToken,
      });
      assert.equal(viewerPurge.status, 403);
    } finally {
      await rig.server.close();
    }
  });
});

function errorFields(body: unknown): string[] {
  if (typeof body !== "object" || body === null) return [];
  const details = (body as { error?: { details?: { fields?: unknown } } }).error?.details;
  return Array.isArray(details?.fields) ? details.fields.filter((field): field is string => typeof field === "string") : [];
}

/** Every tag in the rendered HTML, so text containing `onerror=` is not mistaken for an attribute. */
function htmlTags(html: string): string {
  return [...html.matchAll(/<[^>]*>/g)].map((match) => match[0]).join("\n");
}

function idOf(rig: Rig, publicId: string): string {
  return String(storedRequest(rig, publicId).id);
}

async function qualifiedProposal(
  rig: Rig,
  body: Record<string, unknown> = PROPOSAL,
): Promise<{ id: string; proposalId: string; result: ApiCallResult }> {
  const created = await createIntake(rig);
  const id = idOf(rig, created.publicId);
  await decideGate(rig, id, { gate: "qualified", decision: "approved", note: "fit confirmed" });
  await moveTo(rig, id, "qualified");
  const result = await createProposal(rig, id, body);
  assert.equal(result.status, 201, JSON.stringify(result.body));
  return { id, proposalId: (result.body as { proposal: { id: string } }).proposal.id, result };
}

describe("pilot SOW document", () => {
  it("renders one versioned document into Markdown and HTML and stores its hash", async () => {
    const rig = await makeRig();
    try {
      const { id, proposalId, result } = await qualifiedProposal(rig);
      const proposal = (result.body as {
        proposal: {
          id: string;
          version: number;
          status: string;
          startDate: string;
          endDate: string;
          acceptanceCriteria: string[];
          templateId: string;
          documentSha256: string;
        };
      }).proposal;
      assert.equal(proposal.version, 1);
      assert.equal(proposal.status, "draft");
      assert.equal(proposal.templateId, "pilot-sow/1");
      assert.equal(proposal.startDate, PROPOSAL.startDate);
      assert.equal(proposal.endDate, PROPOSAL.endDate);
      assert.deepEqual(proposal.acceptanceCriteria, PROPOSAL.acceptanceCriteria);
      assert.match(proposal.documentSha256, /^[0-9a-f]{64}$/);

      const first = await getProposalDocument(rig, id, proposalId);
      assert.equal(first.status, 200, JSON.stringify(first.body));
      const doc = (first.body as {
        document: {
          proposalId: string;
          version: number;
          templateId: string;
          startDate: string;
          endDate: string;
          acceptanceCriteria: string[];
          sha256: string;
          htmlSha256: string;
          markdown: string;
          html: string;
        };
      }).document;

      assert.equal(doc.proposalId, proposalId);
      assert.equal(doc.templateId, "pilot-sow/1");
      assert.equal(doc.sha256, proposal.documentSha256);
      assert.equal(doc.sha256, sha256Hex(doc.markdown), "the stored hash covers the Markdown snapshot");
      assert.equal(doc.htmlSha256, sha256Hex(doc.html));

      for (const section of [
        "## 1. Parties",
        "## 2. Engagement",
        "## 3. Scope",
        "## 4. Deliverables",
        "## 5. Out of scope",
        "## 6. Commercial terms",
        "## 7. Acceptance criteria",
        "## 8. Signatures",
        `**Start date:** ${PROPOSAL.startDate}`,
        `**End date:** ${PROPOSAL.endDate}`,
        "US$15,000 - US$40,000",
      ]) {
        assert.ok(doc.markdown.includes(section), `Markdown is missing ${section}`);
      }
      for (const deliverable of PROPOSAL.deliverables) {
        assert.ok(doc.markdown.includes(deliverable));
      }
      for (const criterion of PROPOSAL.acceptanceCriteria) {
        assert.ok(doc.markdown.includes(criterion));
      }
      for (const signer of PROPOSAL.signers) {
        assert.ok(doc.markdown.includes(signer.name), "every signer gets a placeholder line");
        assert.ok(doc.markdown.includes(signer.email));
      }
      assert.match(doc.html, /<h2>3\. Scope<\/h2>/);
      assert.match(doc.html, /<table>/);
      assert.doesNotMatch(doc.html, /<script/i);

      // A second read is byte-identical: HTML is derived from the stored snapshot.
      const again = await getProposalDocument(rig, id, proposalId);
      const second = (again.body as { document: { sha256: string; markdown: string; html: string } }).document;
      assert.equal(second.sha256, doc.sha256);
      assert.equal(second.markdown, doc.markdown);
      assert.equal(second.html, doc.html);
    } finally {
      await rig.server.close();
    }
  });

  it("escapes intake text in Markdown and HTML, with no script, event handler or link", async () => {
    const rig = await makeRig();
    try {
      const hostile = {
        ...PROPOSAL,
        scopeSummary:
          "Ship <script>alert('scope')</script> and [click](javascript:alert(1)) plus " +
          "<img src=x onerror=alert(2)> through a pipe | and an ampersand & and a quote \".",
        deliverables: ["<svg onload=alert(3)>", "[x](javascript:alert(4))", "`code` **bold**"],
        exclusions: ["</script><script>alert(5)</script>"],
        acceptanceCriteria: ["<iframe src=javascript:alert(6)>"],
        signers: [
          { name: "<img src=x onerror=alert(7)>", email: "dana@acme.example", role: "client" },
          PROPOSAL.signers[1],
        ],
      };
      const { id, proposalId } = await qualifiedProposal(rig, hostile);
      const result = await getProposalDocument(rig, id, proposalId);
      assert.equal(result.status, 200, JSON.stringify(result.body));
      const doc = (result.body as { document: { markdown: string; html: string; sha256: string } }).document;

      // The Markdown source keeps the values as text: escaped, never a tag.
      assert.ok(doc.markdown.includes("\\<script\\>"), "Markdown must backslash-escape a raw tag");
      assert.ok(!doc.markdown.includes("<script>"), "Markdown must not contain a live script tag");

      // The HTML has no live tag and no attribute-level handler or URL.
      assert.doesNotMatch(doc.html, /<script/i);
      assert.doesNotMatch(doc.html, /<svg/i);
      assert.doesNotMatch(doc.html, /<img/i);
      assert.doesNotMatch(doc.html, /<iframe/i);
      assert.doesNotMatch(htmlTags(doc.html), /[\s"']on[a-z]+\s*=/i, "no event handler attribute");
      assert.doesNotMatch(doc.html, /href\s*=\s*["']?\s*javascript:/i, "no javascript: link");

      // The text is still shown, escaped, so the operator can see what was submitted.
      assert.ok(doc.html.includes("&lt;script&gt;"));
      assert.ok(doc.html.includes("&amp;"));
      assert.equal(doc.sha256, sha256Hex(doc.markdown));
    } finally {
      await rig.server.close();
    }
  });

  it("refuses an incomplete proposal with every exact field and stores no half-document", async () => {
    const rig = await makeRig();
    try {
      const created = await createIntake(rig);
      const id = idOf(rig, created.publicId);
      await decideGate(rig, id, { gate: "qualified", decision: "approved", note: "fit" });
      await moveTo(rig, id, "qualified");

      const incomplete = {
        ...PROPOSAL,
        scopeSummary: "",
        priceBand: "",
        startDate: "",
        endDate: "",
        acceptanceCriteria: [],
      };
      const result = await createProposal(rig, id, incomplete);
      assert.equal(result.status, 400);
      assert.equal(errorCode(result.body), "proposal_incomplete");
      assert.deepEqual(errorFields(result.body), [
        "scopeSummary",
        "priceBand",
        "startDate",
        "endDate",
        "acceptanceCriteria",
      ]);

      const reversed = await createProposal(rig, id, {
        ...PROPOSAL,
        startDate: "2027-01-15",
        endDate: "2026-12-15",
      });
      assert.equal(reversed.status, 400);
      assert.deepEqual(errorFields(reversed.body), ["startDate", "endDate"]);

      const proposals = rig.server.repo.db
        .prepare("SELECT COUNT(*) AS total FROM pilot_proposals")
        .get() as { total: number };
      assert.equal(Number(proposals.total), 0, "an incomplete proposal must not be stored");
      const documents = rig.server.repo.db
        .prepare("SELECT COUNT(*) AS total FROM pilot_proposal_documents")
        .get() as { total: number };
      assert.equal(Number(documents.total), 0, "a refusal must not leave a document behind");
    } finally {
      await rig.server.close();
    }
  });

  it("keeps a sent proposal immutable and records a revision as version 2", async () => {
    const rig = await makeRig();
    try {
      const { id, proposalId } = await qualifiedProposal(rig);
      await moveTo(rig, id, "proposed");
      assert.equal((await setProposalStatus(rig, id, proposalId, { status: "sent" })).status, 200);

      const before = await getProposalDocument(rig, id, proposalId);
      const beforeDoc = (before.body as { document: { sha256: string; markdown: string } }).document;

      // The database refuses a content edit once the document may have been seen.
      assert.throws(
        () =>
          rig.server.repo.db
            .prepare("UPDATE pilot_proposals SET scope_summary = 'rewritten after sending' WHERE id = ?")
            .run(proposalId),
        /immutable once sent/,
        "a sent proposal's terms must not be editable",
      );
      assert.throws(
        () =>
          rig.server.repo.db
            .prepare("UPDATE pilot_proposal_documents SET markdown = 'rewritten' WHERE proposal_id = ?")
            .run(proposalId),
        /immutable once sent/,
        "a sent proposal's document snapshot must not be editable",
      );

      const revised = await createProposal(rig, id, {
        ...PROPOSAL,
        scopeSummary:
          "Revised scope: gate the release pipeline and add the two staging jobs, with the same evidence trail.",
        priceBand: "5k_15k",
        startDate: "2027-01-04",
        endDate: "2027-02-04",
      });
      assert.equal(revised.status, 201, JSON.stringify(revised.body));
      const version2 = (revised.body as { proposal: { id: string; version: number; documentSha256: string } })
        .proposal;
      assert.equal(version2.version, 2, "a revision is a new version, not an edit");
      assert.notEqual(version2.id, proposalId);
      assert.notEqual(version2.documentSha256, beforeDoc.sha256);

      // Version 1 is still readable and byte-identical after version 2 exists.
      const after = await getProposalDocument(rig, id, proposalId);
      const afterDoc = (after.body as { document: { sha256: string; markdown: string } }).document;
      assert.equal(afterDoc.sha256, beforeDoc.sha256);
      assert.equal(afterDoc.markdown, beforeDoc.markdown);

      // The current proposal is the new draft.
      const record = await detail(rig, id);
      assert.equal(record.proposal?.version, 2);
      assert.equal(record.proposal?.status, "draft");
    } finally {
      await rig.server.close();
    }
  });

  it("refuses a revision once the proposal is signed", async () => {
    const rig = await makeRig();
    try {
      const { id, proposalId } = await qualifiedProposal(rig);
      await moveTo(rig, id, "proposed");
      assert.equal((await setProposalStatus(rig, id, proposalId, { status: "sent" })).status, 200);
      assert.equal((await setProposalStatus(rig, id, proposalId, { status: "signed" })).status, 200);

      const refused = await createProposal(rig, id, PROPOSAL);
      assert.equal(refused.status, 409);
      assert.equal(errorCode(refused.body), "proposal_signed");
    } finally {
      await rig.server.close();
    }
  });
});

describe("pilot delivery runs", () => {
  it("refuses an unapproved start, honours a refusal and demands evidence to abandon", async () => {
    const rig = await makeRig();
    try {
      const { id } = await signedRequest(rig);
      const created = await createDeliveryRun(rig, id);
      assert.equal(created.status, 201, JSON.stringify(created.body));
      const run = deliveryRun(created.body);
      assert.equal(run.state, "queued");
      assert.equal(run.owner, "Delivery Lead");
      assert.equal(run.startedAt, null);
      assert.equal(run.approval, null);

      const skip = await transitionDeliveryRun(rig, id, run.id, { state: "review" });
      assert.equal(skip.status, 409);
      assert.equal(errorCode(skip.body), "illegal_transition");

      const unapproved = await transitionDeliveryRun(rig, id, run.id, { state: "running" });
      assert.equal(unapproved.status, 409);
      assert.equal(errorCode(unapproved.body), "approval_required");

      const refused = await approveDeliveryRun(rig, id, run.id, {
        decision: "refused",
        reason: "delivery window slipped to next quarter",
      });
      assert.equal(refused.status, 201, JSON.stringify(refused.body));
      const refusedRun = deliveryRun(refused.body);
      assert.equal(refusedRun.approval?.decision, "refused");
      assert.ok(refusedRun.approval?.actor, "the approval names its actor");
      assert.ok(refusedRun.approval?.at, "the approval records its time");
      assert.equal(refusedRun.approval?.reason, "delivery window slipped to next quarter");

      const redecide = await approveDeliveryRun(rig, id, run.id, {
        decision: "approved",
        reason: "changed my mind",
      });
      assert.equal(redecide.status, 409);
      assert.equal(errorCode(redecide.body), "approval_already_decided");

      const never = await transitionDeliveryRun(rig, id, run.id, { state: "running" });
      assert.equal(never.status, 409);
      assert.equal(errorCode(never.body), "approval_refused");

      // A refused run still has to end, and the close invariants still apply.
      const closeBody = {
        state: "closed",
        outcome: "abandoned",
        reviewNote: "refused before the kickoff call",
        evidenceBundlePath: "evidence/acme/refusal.md",
      };
      const noEvidence = await transitionDeliveryRun(rig, id, run.id, closeBody);
      assert.equal(noEvidence.status, 409);
      assert.equal(errorCode(noEvidence.body), "evidence_required");

      const evidence = await addDeliveryEvidence(rig, id, run.id, {
        path: "evidence/acme/refusal.md",
        kind: "report",
      });
      assert.equal(evidence.status, 201, JSON.stringify(evidence.body));

      const closed = await transitionDeliveryRun(rig, id, run.id, closeBody);
      assert.equal(closed.status, 200, JSON.stringify(closed.body));
      const closedRun = deliveryRun(closed.body);
      assert.equal(closedRun.state, "closed");
      assert.equal(closedRun.outcome, "abandoned");
      assert.ok(closedRun.endedAt);

      // Closing freed the one-live-run slot for a fresh attempt.
      assert.equal((await createDeliveryRun(rig, id)).status, 201);
    } finally {
      await rig.server.close();
    }
  });

  it("starts only against a signed proposal and one live run at a time", async () => {
    const rig = await makeRig();
    try {
      const intake = await createIntake(rig);
      const intakeId = idOf(rig, intake.publicId);
      const notOpen = await createDeliveryRun(rig, intakeId);
      assert.equal(notOpen.status, 409);
      assert.equal(errorCode(notOpen.body), "delivery_not_open");

      // At `qualified` the proposal is still a draft.
      const { id } = await qualifiedProposal(rig);
      const created = await createDeliveryRun(rig, id);
      assert.equal(created.status, 201, JSON.stringify(created.body));
      const run = deliveryRun(created.body);

      const second = await createDeliveryRun(rig, id);
      assert.equal(second.status, 409);
      assert.equal(errorCode(second.body), "live_run_exists");

      assert.equal(
        (await approveDeliveryRun(rig, id, run.id, { decision: "approved", reason: "scope agreed" })).status,
        201,
      );
      const unsigned = await transitionDeliveryRun(rig, id, run.id, { state: "running" });
      assert.equal(unsigned.status, 409);
      assert.equal(errorCode(unsigned.body), "proposal_not_signed");
    } finally {
      await rig.server.close();
    }
  });

  it("walks running -> review -> closed and refuses every close precondition", async () => {
    const rig = await makeRig();
    try {
      const { id } = await signedRequest(rig);
      const run = deliveryRun((await createDeliveryRun(rig, id)).body);
      assert.equal(
        (await approveDeliveryRun(rig, id, run.id, { decision: "approved", reason: "delivery window agreed" })).status,
        201,
      );

      const started = await transitionDeliveryRun(rig, id, run.id, { state: "running" });
      assert.equal(started.status, 200, JSON.stringify(started.body));
      const running = deliveryRun(started.body);
      assert.equal(running.state, "running");
      assert.ok(running.startedAt, "starting records the start time");

      const blockedNoReason = await transitionDeliveryRun(rig, id, run.id, { state: "blocked" });
      assert.equal(blockedNoReason.status, 409);
      assert.equal(errorCode(blockedNoReason.body), "blocked_reason_required");

      const blocked = await transitionDeliveryRun(rig, id, run.id, {
        state: "blocked",
        reason: "client access pending",
      });
      assert.equal(blocked.status, 200, JSON.stringify(blocked.body));
      const blockedRun = deliveryRun(blocked.body);
      assert.equal(blockedRun.state, "blocked");
      assert.equal(blockedRun.resumeState, "running");
      assert.equal(blockedRun.blockedReason, "client access pending");

      const skipped = await transitionDeliveryRun(rig, id, run.id, { state: "review" });
      assert.equal(skipped.status, 409);
      assert.equal(errorCode(skipped.body), "illegal_transition");

      // Unblocking resumes where it stopped and keeps the recorded start time.
      const resumed = await transitionDeliveryRun(rig, id, run.id, { state: "running" });
      assert.equal(resumed.status, 200, JSON.stringify(resumed.body));
      const resumedRun = deliveryRun(resumed.body);
      assert.equal(resumedRun.resumeState, null);
      assert.equal(resumedRun.blockedReason, null);
      assert.equal(resumedRun.startedAt, running.startedAt);

      assert.equal((await transitionDeliveryRun(rig, id, run.id, { state: "review" })).status, 200);

      const path = "evidence/acme/release-traces.sha256";
      assert.equal(
        (await addDeliveryEvidence(rig, id, run.id, { path, kind: "trace" })).status,
        201,
      );
      const duplicate = await addDeliveryEvidence(rig, id, run.id, { path, kind: "trace" });
      assert.equal(duplicate.status, 409);
      assert.equal(errorCode(duplicate.body), "evidence_exists");

      const noOutcome = await transitionDeliveryRun(rig, id, run.id, {
        state: "closed",
        reviewNote: "traces reviewed",
        evidenceBundlePath: "evidence/acme",
      });
      assert.equal(noOutcome.status, 409);
      assert.equal(errorCode(noOutcome.body), "outcome_required");

      const noNote = await transitionDeliveryRun(rig, id, run.id, {
        state: "closed",
        outcome: "delivered",
        evidenceBundlePath: "evidence/acme",
      });
      assert.equal(noNote.status, 409);
      assert.equal(errorCode(noNote.body), "review_note_required");

      const noBundle = await transitionDeliveryRun(rig, id, run.id, {
        state: "closed",
        outcome: "delivered",
        reviewNote: "traces reviewed",
      });
      assert.equal(noBundle.status, 409);
      assert.equal(errorCode(noBundle.body), "evidence_bundle_required");

      const closed = await transitionDeliveryRun(rig, id, run.id, {
        state: "closed",
        outcome: "delivered",
        reviewNote: "traces reviewed and accepted by the client auditor",
        evidenceBundlePath: "evidence/acme",
      });
      assert.equal(closed.status, 200, JSON.stringify(closed.body));
      const closedRun = deliveryRun(closed.body);
      assert.equal(closedRun.state, "closed");
      assert.equal(closedRun.outcome, "delivered");
      assert.ok(closedRun.endedAt);
      assert.equal(closedRun.evidenceCount, 1);

      // Closed is terminal; a correction is a new run, not an edit.
      const reopen = await transitionDeliveryRun(rig, id, run.id, { state: "running" });
      assert.equal(reopen.status, 409);
      assert.equal(errorCode(reopen.body), "illegal_transition");
      const lateEvidence = await addDeliveryEvidence(rig, id, run.id, {
        path: "evidence/acme/late.txt",
        kind: "log",
      });
      assert.equal(lateEvidence.status, 409);
      assert.equal(errorCode(lateEvidence.body), "delivery_closed");
    } finally {
      await rig.server.close();
    }
  });

  it("can abandon a blocked run without replaying the chain", async () => {
    const rig = await makeRig();
    try {
      const { id } = await signedRequest(rig);
      const run = deliveryRun((await createDeliveryRun(rig, id)).body);
      assert.equal(
        (await approveDeliveryRun(rig, id, run.id, { decision: "approved", reason: "scope agreed" })).status,
        201,
      );
      assert.equal((await transitionDeliveryRun(rig, id, run.id, { state: "running" })).status, 200);
      assert.equal(
        (await transitionDeliveryRun(rig, id, run.id, { state: "blocked", reason: "client infrastructure down" })).status,
        200,
      );
      assert.equal(
        (await addDeliveryEvidence(rig, id, run.id, { path: "evidence/acme/outage.log", kind: "log" })).status,
        201,
      );

      const closed = await transitionDeliveryRun(rig, id, run.id, {
        state: "closed",
        outcome: "abandoned",
        reviewNote: "client withdrew the infrastructure this quarter",
        evidenceBundlePath: "evidence/acme",
      });
      assert.equal(closed.status, 200, JSON.stringify(closed.body));
      const closedRun = deliveryRun(closed.body);
      assert.equal(closedRun.state, "closed");
      assert.equal(closedRun.outcome, "abandoned");
      assert.equal(closedRun.resumeState, null);
      assert.equal(closedRun.blockedReason, null);
    } finally {
      await rig.server.close();
    }
  });

  it("shows stage and evidence summary publicly, while paths and notes stay admin-only", async () => {
    const rig = await makeRig();
    try {
      const { id, publicId } = await signedRequest(rig);

      // Before a run, the public status says so plainly.
      const before = await getStatus(rig, publicId);
      assert.equal((before.body as { request: { delivery: unknown } }).request.delivery, null);

      const run = deliveryRun((await createDeliveryRun(rig, id)).body);
      assert.equal(
        (await approveDeliveryRun(rig, id, run.id, { decision: "approved", reason: "delivery window agreed on the kickoff call" })).status,
        201,
      );
      assert.equal((await transitionDeliveryRun(rig, id, run.id, { state: "running" })).status, 200);

      const evidencePath = "evidence/internal/acme/release-traces.sha256";
      const bundle = "s3://dirgha-internal/acme/run-1";
      const reviewNote = "internal: the nightly trace was flaky, the rerun passed";
      const approvalReason = "delivery window agreed on the kickoff call";
      assert.equal(
        (await addDeliveryEvidence(rig, id, run.id, { path: evidencePath, kind: "trace" })).status,
        201,
      );
      assert.equal((await transitionDeliveryRun(rig, id, run.id, { state: "review" })).status, 200);
      const closed = await transitionDeliveryRun(rig, id, run.id, {
        state: "closed",
        outcome: "delivered",
        reviewNote,
        evidenceBundlePath: bundle,
      });
      assert.equal(closed.status, 200, JSON.stringify(closed.body));

      const status = await getStatus(rig, publicId);
      assert.equal(status.headers.get("x-robots-tag"), "noindex, nofollow");
      const publicDelivery = (
        status.body as {
          request: {
            delivery: {
              state: string;
              outcome: string | null;
              startedAt: string | null;
              endedAt: string | null;
              evidence: { count: number; latest: { kind: string; recordedAt: string } | null };
            };
          };
        }
      ).request.delivery;
      assert.equal(publicDelivery.state, "closed");
      assert.equal(publicDelivery.outcome, "delivered");
      assert.ok(publicDelivery.startedAt);
      assert.ok(publicDelivery.endedAt);
      assert.equal(publicDelivery.evidence.count, 1);
      assert.equal(publicDelivery.evidence.latest?.kind, "trace");
      assert.ok(publicDelivery.evidence.latest?.recordedAt);

      const serialized = JSON.stringify(publicDelivery);
      for (const internal of ["Delivery Lead", evidencePath, bundle, reviewNote, approvalReason, "dirgha-internal"]) {
        assert.ok(!serialized.includes(internal), `public delivery must not expose ${internal}`);
      }
      for (const field of ["owner", "reviewNote", "evidenceBundlePath", "approval", "blockedReason"]) {
        assert.ok(!(field in publicDelivery), `public delivery must not carry ${field}`);
      }

      // The admin projection is the whole record, including every path.
      const admin = await listDeliveryRuns(rig, id);
      assert.equal(admin.status, 200, JSON.stringify(admin.body));
      const [adminRun] = deliveryRuns(admin.body);
      assert.ok(adminRun);
      assert.equal(adminRun.owner, "Delivery Lead");
      assert.equal(adminRun.state, "closed");
      assert.equal(adminRun.outcome, "delivered");
      assert.equal(adminRun.reviewNote, reviewNote);
      assert.equal(adminRun.evidenceBundlePath, bundle);
      assert.equal(adminRun.approval?.decision, "approved");
      assert.equal(adminRun.approval?.reason, approvalReason);
      assert.ok(adminRun.approval?.actor);
      assert.ok(adminRun.approval?.at);
      assert.equal(adminRun.evidence.length, 1);
      assert.equal(adminRun.evidence[0]?.path, evidencePath);
      assert.equal(adminRun.evidence[0]?.kind, "trace");
      assert.ok(adminRun.evidence[0]?.recordedBy);

      // Reads: a viewer may look, an anonymous caller may not. A run is opened
      // by an admin, so the approver's role is not enough for that write.
      assert.equal((await listDeliveryRuns(rig, id, rig.viewerToken)).status, 200);
      assert.equal((await listDeliveryRuns(rig, id, null)).status, 401);
      const approverCreate = await api(rig.server.baseUrl, "POST", `/api/v1/pilot/requests/${id}/delivery`, {
        body: { owner: "Approver" },
        token: rig.approverToken,
      });
      assert.equal(approverCreate.status, 403);
    } finally {
      await rig.server.close();
    }
  });

  it("validates the owner, the evidence reference and the target state", async () => {
    const rig = await makeRig();
    try {
      const { id } = await signedRequest(rig);

      const noOwner = await createDeliveryRun(rig, id, {});
      assert.equal(noOwner.status, 400);

      const run = deliveryRun((await createDeliveryRun(rig, id)).body);
      assert.equal(
        (await approveDeliveryRun(rig, id, run.id, { decision: "approved", reason: "scope agreed" })).status,
        201,
      );
      assert.equal((await transitionDeliveryRun(rig, id, run.id, { state: "running" })).status, 200);

      const traversal = await addDeliveryEvidence(rig, id, run.id, {
        path: "evidence/../secret",
        kind: "report",
      });
      assert.equal(traversal.status, 400);
      const control = await addDeliveryEvidence(rig, id, run.id, {
        path: "evidence/a\nb",
        kind: "report",
      });
      assert.equal(control.status, 400);
      const badKind = await addDeliveryEvidence(rig, id, run.id, {
        path: "evidence/ok.txt",
        kind: "video",
      });
      assert.equal(badKind.status, 400);

      const badState = await transitionDeliveryRun(rig, id, run.id, { state: "paused" });
      assert.equal(badState.status, 400);
      const badOutcome = await transitionDeliveryRun(rig, id, run.id, {
        state: "closed",
        outcome: "shipped",
        reviewNote: "looks done",
        evidenceBundlePath: "evidence/acme",
      });
      assert.equal(badOutcome.status, 400);
    } finally {
      await rig.server.close();
    }
  });
});

describe("pilot external-act boundary", () => {
  it("contains no send, billing or e-sign call site in the module", () => {
    const dir = join(import.meta.dirname, "..", "src", "pilot");
    const files = readdirSync(dir).filter((name) => name.endsWith(".ts"));
    assert.ok(files.length >= 5, "expected the pilot module sources");
    const source = files
      .map((name) => readFileSync(join(dir, name), "utf8"))
      .join("\n")
      .toLowerCase();

    for (const forbidden of [
      "fetch(",
      "node:http",
      "node:https",
      "razorpay",
      "stripe",
      "resend",
      "nodemailer",
      "sendgrid",
      "smtp",
      "docusign",
      "dropbox sign",
      "xmlhttprequest",
    ]) {
      assert.ok(!source.includes(forbidden), `pilot module must not reference ${forbidden}`);
    }
    for (const forbiddenImport of ["../billing/", "../chat/", "../contact/"]) {
      assert.ok(!source.includes(forbiddenImport), `pilot module must not import ${forbiddenImport}`);
    }
  });
});
