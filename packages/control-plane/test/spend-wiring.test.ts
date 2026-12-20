/**
 * Dirgha Spend wiring over the real control plane: avatar usage against the
 * shared ledger (over-budget 409 with reason, idempotent duplicates, dry-run
 * zero mutations, receipt/audit links), hierarchical team caps, relay leg
 * reserve/release/park, and approval-gated budget raises applied once.
 */

import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { describe, it } from "node:test";
import { api, startTestServer, type TestServer } from "./support.ts";
import {
  addMemberOrFail,
  createWorkspace,
  mintTokenOrFail,
  registerUser,
  type AuthSession,
} from "./auth-helpers.ts";
import { verifySpendExport } from "../../../src/spend/verify.ts";
import { applyApprovedBudgetAction } from "../src/spend/apply.ts";
import { applyApprovedRelayAction } from "../src/avatars/relay-apply.ts";
import {
  readWorkspaceSpendExport,
  spendLedgerPath,
} from "../src/spend/service.ts";

const EVAL_NUMBER = resolve(import.meta.dirname, "../../..", "bench/relay-swarm/eval-number.mjs");

interface AvatarDto {
  id: string;
  budgetCents: number;
  spentCents: number;
  lastActiveAt: string | null;
}

interface TeamDto {
  id: string;
  budgetCents: number;
  spentCents: number;
}

interface Fixture {
  server: TestServer;
  owner: AuthSession;
  workspaceId: string;
  runnerToken: string;
}

async function fixture(): Promise<Fixture> {
  const server = await startTestServer();
  const owner = await registerUser(server, `spend-owner-${Date.now()}-${Math.random()}@example.test`);
  const workspace = await createWorkspace(server, owner, "Spend Wiring WS");
  const runnerToken = (await mintTokenOrFail(server, owner, workspace.id, "spend-runner", "approver")).token;
  return { server, owner, workspaceId: workspace.id, runnerToken };
}

async function createAvatar(fx: Fixture, body: Record<string, unknown> = {}): Promise<AvatarDto> {
  const res = await api<{ avatar: AvatarDto }>(
    fx.server.baseUrl,
    "POST",
    `/api/v1/workspaces/${fx.workspaceId}/avatars`,
    {
      cookie: fx.owner.cookie,
      csrf: fx.owner.csrfToken,
      body: {
        name: "Metered Avatar",
        role: "Worker",
        instructions: "Do metered work.",
        model: "test/model",
        ...body,
      },
    },
  );
  assert.equal(res.status, 201, JSON.stringify(res.body));
  return res.body.avatar;
}

async function getAvatar(fx: Fixture, avatarId: string): Promise<AvatarDto> {
  const res = await api<{ avatar: AvatarDto }>(
    fx.server.baseUrl,
    "GET",
    `/api/v1/workspaces/${fx.workspaceId}/avatars/${avatarId}`,
    { cookie: fx.owner.cookie },
  );
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return res.body.avatar;
}

function usage(
  fx: Fixture,
  avatarId: string,
  body: Record<string, unknown>,
): Promise<{ status: number; body: any }> {
  return api(fx.server.baseUrl, "POST", `/api/v1/workspaces/${fx.workspaceId}/avatars/${avatarId}/usage`, {
    cookie: fx.owner.cookie,
    csrf: fx.owner.csrfToken,
    body,
  });
}

function decide(fx: Fixture, approvalId: string, decision: "approve" | "refuse"): Promise<{ status: number; body: any }> {
  return api(fx.server.baseUrl, "POST", `/api/v1/approvals/${approvalId}/decide`, {
    cookie: fx.owner.cookie,
    csrf: fx.owner.csrfToken,
    body: { decision },
  });
}

function verifyLiveExport(fx: Fixture): ReturnType<typeof verifySpendExport> {
  const key = fx.server.repo.workspaceKey(fx.workspaceId);
  assert.ok(key, "workspace key exists after a live spend mutation");
  const exported = readWorkspaceSpendExport(fx.server.repo, fx.server.config, fx.workspaceId);
  const verified = verifySpendExport(exported, key.publicKeyPem);
  assert.equal(verified.ok, true, verified.errors.join("; "));
  return verified;
}

describe("Dirgha Spend control-plane wiring", () => {
  it("wires avatar usage to the shared ledger with idempotency, over-budget 409, dry-run and audit links", async (t) => {
    const fx = await fixture();
    t.after(() => fx.server.close());
    const avatar = await createAvatar(fx, { budgetCents: 100 });

    // Dry-run leaves zero mutations: no ledger file, no workspace key, no row change.
    const dry = await usage(fx, avatar.id, {
      cents: 30,
      idempotencyKey: "dry-1",
      dryRun: true,
    });
    assert.equal(dry.status, 200, JSON.stringify(dry.body));
    assert.equal(dry.body.dryRun, true);
    assert.equal(dry.body.avatar.spentCents, 0);
    assert.equal(dry.body.spend.dryRun, true);
    assert.equal(dry.body.spend.idempotent, false);
    assert.equal(existsSync(spendLedgerPath(fx.server.config, fx.workspaceId)), false);
    assert.equal(fx.server.repo.workspaceKey(fx.workspaceId), undefined);
    assert.equal((await getAvatar(fx, avatar.id)).spentCents, 0);

    // First live usage reserves and commits, returning receipt/audit links.
    const first = await usage(fx, avatar.id, {
      cents: 40,
      idempotencyKey: "u-1",
      note: "model tokens",
    });
    assert.equal(first.status, 200, JSON.stringify(first.body));
    assert.equal(first.body.avatar.spentCents, 40);
    assert.equal(first.body.spend.idempotent, false);
    assert.equal(first.body.spend.dryRun, false);
    assert.match(first.body.spend.receiptId, /^rcpt_/);
    assert.match(first.body.spend.entryHash, /^sha256:[a-f0-9]{64}$/);
    assert.match(first.body.spend.auditHash, /^sha256:[a-f0-9]{64}$/);
    assert.match(first.body.spend.policyVersionHash, /^sha256:[a-f0-9]{64}$/);
    assert.equal(first.body.spend.scopes.length, 1);

    // Duplicate idempotency key returns the original receipt and never double-charges.
    const duplicate = await usage(fx, avatar.id, {
      cents: 40,
      idempotencyKey: "u-1",
      note: "model tokens",
    });
    assert.equal(duplicate.status, 200, JSON.stringify(duplicate.body));
    assert.equal(duplicate.body.avatar.spentCents, 40);
    assert.equal(duplicate.body.spend.idempotent, true);
    assert.equal(duplicate.body.spend.reservationId, first.body.spend.reservationId);
    assert.equal(duplicate.body.spend.receiptId, first.body.spend.receiptId);

    // Same key with a different amount is an idempotency conflict.
    const conflict = await usage(fx, avatar.id, { cents: 41, idempotencyKey: "u-1" });
    assert.equal(conflict.status, 409, JSON.stringify(conflict.body));
    assert.equal(conflict.body.error.code, "conflict");
    assert.equal(conflict.body.error.details.reasonCode, "IDEMPOTENCY_CONFLICT");
    assert.equal((await getAvatar(fx, avatar.id)).spentCents, 40);

    // Over-budget is a 409 deny with a reason code and no row mutation.
    const over = await usage(fx, avatar.id, { cents: 61, idempotencyKey: "u-2" });
    assert.equal(over.status, 409, JSON.stringify(over.body));
    assert.equal(over.body.error.code, "conflict");
    assert.equal(over.body.error.message, "Avatar budget exceeded");
    assert.equal(over.body.error.details.reasonCode, "CAP_LIFETIME");
    assert.equal((await getAvatar(fx, avatar.id)).spentCents, 40);

    // Exact remaining budget succeeds, one more cent is denied.
    const exact = await usage(fx, avatar.id, { cents: 60, idempotencyKey: "u-3" });
    assert.equal(exact.status, 200, JSON.stringify(exact.body));
    assert.equal(exact.body.avatar.spentCents, 100);
    const extra = await usage(fx, avatar.id, { cents: 1, idempotencyKey: "u-4" });
    assert.equal(extra.status, 409, JSON.stringify(extra.body));
    assert.equal(extra.body.error.details.reasonCode, "CAP_LIFETIME");

    // The ledger export verifies offline and the response links point at real
    // receipts/audit events in the hash chain.
    const key = fx.server.repo.workspaceKey(fx.workspaceId);
    assert.ok(key);
    const exported = readWorkspaceSpendExport(fx.server.repo, fx.server.config, fx.workspaceId);
    assert.equal(verifySpendExport(exported, key.publicKeyPem).ok, true);
    assert.equal(exported.reservations.filter((r) => r.status === "committed").length, 2);
    assert.ok(exported.receipts.some((r) => r.receiptId === first.body.spend.receiptId));
    assert.ok(exported.audit.some((a) => a.id === first.body.spend.auditId && a.hash === first.body.spend.auditHash));
    assert.ok(exported.entries.some((e) => e.seq === first.body.spend.entrySeq && e.hash === first.body.spend.entryHash));
  });

  it("applies an approved avatar budget raise once and emits signed/audited event links", async (t) => {
    const fx = await fixture();
    t.after(() => fx.server.close());
    const avatar = await createAvatar(fx, { budgetCents: 100 });
    const used = await usage(fx, avatar.id, { cents: 40, idempotencyKey: "r-1" });
    assert.equal(used.status, 200, JSON.stringify(used.body));
    const envelopeId = used.body.spend.envelopeId as string;

    // PATCH raising the budget opens an approval and never mutates.
    const requested = await api<{ status: string; approvalId: string; approval: any }>(
      fx.server.baseUrl,
      "PATCH",
      `/api/v1/workspaces/${fx.workspaceId}/avatars/${avatar.id}`,
      {
        cookie: fx.owner.cookie,
        csrf: fx.owner.csrfToken,
        body: { budgetCents: 200 },
      },
    );
    assert.equal(requested.status, 202, JSON.stringify(requested.body));
    assert.equal(requested.body.status, "pending_approval");
    assert.equal(requested.body.approval.tool, "avatar.budget");
    assert.equal(requested.body.approval.action, "raise_budget");
    assert.equal(requested.body.approval.target, avatar.id);
    assert.deepEqual(requested.body.approval.input, { avatarId: avatar.id, additionalCents: 100 });
    assert.equal(requested.body.approval.ruleId, "avatar.budget.raise_budget");
    assert.equal((await getAvatar(fx, avatar.id)).budgetCents, 100);
    const beforeLedger = readWorkspaceSpendExport(fx.server.repo, fx.server.config, fx.workspaceId);
    assert.equal(beforeLedger.envelopes.find((e) => e.id === envelopeId)?.lifetimeCap, 100);

    const approved = await decide(fx, requested.body.approvalId, "approve");
    assert.equal(approved.status, 200, JSON.stringify(approved.body));
    assert.equal(approved.body.approval.status, "approved");
    assert.equal(approved.body.applied.applied, true);
    assert.equal(approved.body.applied.budgetCents, 200);
    assert.equal(approved.body.applied.targetAvatarId, avatar.id);
    assert.match(approved.body.applied.spendAuditHash, /^sha256:[a-f0-9]{64}$/);
    assert.equal((await getAvatar(fx, avatar.id)).budgetCents, 200);

    // Ledger envelope raised with a signed caps_updated audit event.
    const afterLedger = readWorkspaceSpendExport(fx.server.repo, fx.server.config, fx.workspaceId);
    const envelope = afterLedger.envelopes.find((e) => e.id === envelopeId);
    assert.ok(envelope);
    assert.equal(envelope.lifetimeCap, 200);
    assert.ok(envelope.dayCap >= 200);
    assert.equal(envelope.perTxCap, 200);
    assert.equal(envelope.policyVersionHash, approved.body.applied.policyVersionHash);
    const capsEvent = afterLedger.audit.find(
      (event) => event.kind === "envelope.caps_updated" && event.data.approvalId === requested.body.approvalId,
    );
    assert.ok(capsEvent);
    assert.equal(capsEvent.id, approved.body.applied.spendAuditId);
    assert.equal(capsEvent.hash, approved.body.applied.spendAuditHash);
    verifyLiveExport(fx);

    // Durable control-plane event carries the same audit/receipt links.
    const events = fx.server.repo.listEvents(fx.workspaceId).filter((event) => event.type === "spend.budget_raised");
    assert.equal(events.length, 1);
    const payload = JSON.parse(events[0]!.payloadJson) as Record<string, unknown>;
    assert.equal(payload.approvalId, requested.body.approvalId);
    assert.equal(payload.budgetCents, 200);
    assert.equal(payload.spendAuditId, approved.body.applied.spendAuditId);
    assert.equal(payload.policyVersionHash, approved.body.applied.policyVersionHash);
    assert.equal(JSON.stringify(payload).includes("PRIVATE KEY"), false);

    // New budget is spendable; the old cap no longer blocks.
    const spendMore = await usage(fx, avatar.id, { cents: 160, idempotencyKey: "r-2" });
    assert.equal(spendMore.status, 200, JSON.stringify(spendMore.body));
    assert.equal(spendMore.body.avatar.spentCents, 200);
    const over = await usage(fx, avatar.id, { cents: 1, idempotencyKey: "r-3" });
    assert.equal(over.status, 409);

    // A second decision is 409 and a direct replay fails closed.
    const second = await decide(fx, requested.body.approvalId, "approve");
    assert.equal(second.status, 409, JSON.stringify(second.body));
    const stored = fx.server.repo.approvalById(requested.body.approvalId);
    assert.ok(stored);
    const replay = applyApprovedBudgetAction(fx.server.repo, fx.server.config, stored, new Date().toISOString());
    assert.equal(replay.applied, false);
    assert.equal(replay.error, "already_applied");
    const finalLedger = readWorkspaceSpendExport(fx.server.repo, fx.server.config, fx.workspaceId);
    assert.equal(
      finalLedger.audit.filter(
        (event) => event.kind === "envelope.caps_updated" && event.data.approvalId === requested.body.approvalId,
      ).length,
      1,
    );
    assert.equal((await getAvatar(fx, avatar.id)).budgetCents, 200);

    // Refused raise never applies.
    const refusedRequest = await api<{ approvalId: string }>(
      fx.server.baseUrl,
      "PATCH",
      `/api/v1/workspaces/${fx.workspaceId}/avatars/${avatar.id}`,
      {
        cookie: fx.owner.cookie,
        csrf: fx.owner.csrfToken,
        body: { budgetCents: 300 },
      },
    );
    assert.equal(refusedRequest.status, 202);
    const refused = await decide(fx, refusedRequest.body.approvalId, "refuse");
    assert.equal(refused.status, 200, JSON.stringify(refused.body));
    assert.deepEqual(refused.body.applied, { applied: false, error: "not_approved" });
    assert.equal((await getAvatar(fx, avatar.id)).budgetCents, 200);
  });

  it("enforces team envelopes over member avatars and applies a team raise once", async (t) => {
    const fx = await fixture();
    t.after(() => fx.server.close());
    const lead = await createAvatar(fx, { name: "Lead", budgetCents: 100 });
    const member = await createAvatar(fx, { name: "Member", budgetCents: 100 });

    const teamRes = await api<{ team: TeamDto }>(
      fx.server.baseUrl,
      "POST",
      `/api/v1/workspaces/${fx.workspaceId}/avatar-teams`,
      {
        cookie: fx.owner.cookie,
        csrf: fx.owner.csrfToken,
        body: { name: "Spend Team", leadAvatarId: lead.id },
      },
    );
    assert.equal(teamRes.status, 201, JSON.stringify(teamRes.body));
    const teamId = teamRes.body.team.id;
    const addMember = await api(
      fx.server.baseUrl,
      "POST",
      `/api/v1/workspaces/${fx.workspaceId}/avatar-teams/${teamId}/members`,
      {
        cookie: fx.owner.cookie,
        csrf: fx.owner.csrfToken,
        body: { avatarId: member.id, memberRole: "specialist" },
      },
    );
    assert.equal(addMember.status, 201, JSON.stringify(addMember.body));

    // Initial team cap is set directly (0 -> positive is not a raise).
    const setBudget = await api<{ team: TeamDto }>(
      fx.server.baseUrl,
      "PATCH",
      `/api/v1/workspaces/${fx.workspaceId}/avatar-teams/${teamId}`,
      {
        cookie: fx.owner.cookie,
        csrf: fx.owner.csrfToken,
        body: { budgetCents: 100 },
      },
    );
    assert.equal(setBudget.status, 200, JSON.stringify(setBudget.body));
    assert.equal(setBudget.body.team.budgetCents, 100);
    assert.equal(setBudget.body.team.spentCents, 0);

    // Lead spends 60: both avatar and parent team envelopes are charged.
    const first = await usage(fx, lead.id, { cents: 60, idempotencyKey: "team-1" });
    assert.equal(first.status, 200, JSON.stringify(first.body));
    assert.equal(first.body.avatar.spentCents, 60);
    assert.equal(first.body.spend.scopes.length, 2);
    assert.ok(first.body.spend.scopes.some((scope: any) => scope.scope.kind === "team" && scope.scope.id === teamId));
    const teamAfterFirst = await api<{ team: TeamDto }>(
      fx.server.baseUrl,
      "GET",
      `/api/v1/workspaces/${fx.workspaceId}/avatar-teams/${teamId}`,
      { cookie: fx.owner.cookie },
    );
    assert.equal(teamAfterFirst.body.team.spentCents, 60);

    // Member has 100 of its own but the team only has 40 left -> team denies.
    const denied = await usage(fx, member.id, { cents: 50, idempotencyKey: "team-2" });
    assert.equal(denied.status, 409, JSON.stringify(denied.body));
    assert.equal(denied.body.error.code, "conflict");
    assert.equal(denied.body.error.message, "Team budget exceeded");
    assert.equal(denied.body.error.details.reasonCode, "CAP_LIFETIME");
    assert.equal(denied.body.error.details.scope, "team");
    assert.equal((await getAvatar(fx, member.id)).spentCents, 0);
    verifyLiveExport(fx);

    // Raising the team budget opens an approval and applies once.
    const requested = await api<{ status: string; approvalId: string; approval: any }>(
      fx.server.baseUrl,
      "PATCH",
      `/api/v1/workspaces/${fx.workspaceId}/avatar-teams/${teamId}`,
      {
        cookie: fx.owner.cookie,
        csrf: fx.owner.csrfToken,
        body: { budgetCents: 150 },
      },
    );
    assert.equal(requested.status, 202, JSON.stringify(requested.body));
    assert.equal(requested.body.approval.tool, "avatar.team");
    assert.equal(requested.body.approval.target, teamId);
    assert.deepEqual(requested.body.approval.input, { teamId, additionalCents: 50 });
    assert.equal(requested.body.approval.ruleId, "avatar.team.raise_budget");

    const approved = await decide(fx, requested.body.approvalId, "approve");
    assert.equal(approved.status, 200, JSON.stringify(approved.body));
    assert.equal(approved.body.applied.applied, true);
    assert.equal(approved.body.applied.budgetCents, 150);
    assert.equal(approved.body.applied.targetTeamId, teamId);
    const teamDetail = await api<{ team: TeamDto }>(
      fx.server.baseUrl,
      "GET",
      `/api/v1/workspaces/${fx.workspaceId}/avatar-teams/${teamId}`,
      { cookie: fx.owner.cookie },
    );
    assert.equal(teamDetail.body.team.budgetCents, 150);

    // The previously denied member usage now fits inside the raised team cap.
    const retry = await usage(fx, member.id, { cents: 50, idempotencyKey: "team-2" });
    assert.equal(retry.status, 200, JSON.stringify(retry.body));
    assert.equal(retry.body.avatar.spentCents, 50);
    const afterRetry = await api<{ team: TeamDto }>(
      fx.server.baseUrl,
      "GET",
      `/api/v1/workspaces/${fx.workspaceId}/avatar-teams/${teamId}`,
      { cookie: fx.owner.cookie },
    );
    assert.equal(afterRetry.body.team.spentCents, 110);

    const teamEvents = fx.server.repo
      .listEvents(fx.workspaceId)
      .filter((event) => event.type === "spend.budget_raised");
    assert.equal(teamEvents.length, 1);
    const payload = JSON.parse(teamEvents[0]!.payloadJson) as Record<string, unknown>;
    assert.equal(payload.scopeKind, "team");
    assert.equal(payload.scopeId, teamId);
    assert.equal(payload.approvalId, requested.body.approvalId);
    verifyLiveExport(fx);

    const stored = fx.server.repo.approvalById(requested.body.approvalId);
    assert.ok(stored);
    const replay = applyApprovedBudgetAction(fx.server.repo, fx.server.config, stored, new Date().toISOString());
    assert.equal(replay.applied, false);
    assert.equal(replay.error, "already_applied");
    const teamAfterReplay = await api<{ team: TeamDto }>(
      fx.server.baseUrl,
      "GET",
      `/api/v1/workspaces/${fx.workspaceId}/avatar-teams/${teamId}`,
      { cookie: fx.owner.cookie },
    );
    assert.equal(teamAfterReplay.body.team.budgetCents, 150);
  });

  it("reserves relay legs, releases on failed runs, parks at cap and raises the envelope through approval", async (t) => {
    const fx = await fixture();
    t.after(() => fx.server.close());

    async function createRelay(overrides: Record<string, unknown> = {}): Promise<{ relay: any; leg: any }> {
      const res = await api<{ relay: any; leg: any }>(
        fx.server.baseUrl,
        "POST",
        `/api/v1/workspaces/${fx.workspaceId}/avatar-relays`,
        {
          cookie: fx.owner.cookie,
          csrf: fx.owner.csrfToken,
          body: {
            name: "Spend Relay",
            goalPrompt: "Minimize the numeric artifact.",
            evaluatorCmd: process.execPath,
            evaluatorArgs: [EVAL_NUMBER, "artifact.txt"],
            artifactPath: "artifact.txt",
            seedArtifact: "100",
            targetScore: 1,
            budgetCents: 20,
            legBudgetCents: 10,
            maxLegs: 5,
            ...overrides,
          },
        },
      );
      assert.equal(res.status, 201, JSON.stringify(res.body));
      return res.body;
    }

    async function claimRelayRun(): Promise<{ run: any; leaseToken: string }> {
      const res = await api<{ run: any; leaseToken: string }>(
        fx.server.baseUrl,
        "POST",
        `/api/v1/workspaces/${fx.workspaceId}/automation-runs/claim`,
        { body: { owner: "spend-relay-runner", leaseMs: 60_000 }, token: fx.runnerToken },
      );
      assert.equal(res.status, 200, JSON.stringify(res.body));
      assert.ok(res.body.run, "expected a queued relay run");
      return { run: res.body.run, leaseToken: res.body.leaseToken };
    }

    // Relay 1: a failed run releases its leg reservation and restores budget.
    const relay1 = await createRelay({ name: "Failure Relay" });
    assert.equal(relay1.relay.spentCents, 10);
    assert.equal(relay1.leg.status, "queued");
    const export1 = readWorkspaceSpendExport(fx.server.repo, fx.server.config, fx.workspaceId);
    const envelope1 = export1.envelopes.find((e) => e.scope.kind === "relay" && e.scope.id === relay1.relay.id);
    assert.ok(envelope1);
    assert.equal(envelope1.lifetimeCap, 20);
    const reservation1 = export1.reservations.find((r) => r.envelopeId === envelope1.id);
    assert.equal(reservation1?.status, "in_flight");
    assert.equal(reservation1?.amount, 10);

    const run1 = await claimRelayRun();
    const failed = await api(
      fx.server.baseUrl,
      "POST",
      `/api/v1/workspaces/${fx.workspaceId}/automation-runs/${run1.run.id}/complete`,
      {
        body: { leaseToken: run1.leaseToken, status: "failed", error: "leg crashed", errorClass: "test" },
        token: fx.runnerToken,
      },
    );
    assert.equal(failed.status, 200, JSON.stringify(failed.body));
    assert.equal((failed.body as any).run.status, "failed");
    const afterFailure = await api<{ relay: any; legs: any[] }>(
      fx.server.baseUrl,
      "GET",
      `/api/v1/workspaces/${fx.workspaceId}/avatar-relays/${relay1.relay.id}`,
      { cookie: fx.owner.cookie },
    );
    assert.equal(afterFailure.body.relay.spentCents, 0, "failed leg releases its reserved budget");
    const exportAfterFailure = readWorkspaceSpendExport(fx.server.repo, fx.server.config, fx.workspaceId);
    const released = exportAfterFailure.reservations.find((r) => r.id === reservation1?.id);
    assert.equal(released?.status, "released");
    assert.equal(released?.releaseReason, "relay_leg_failed");
    verifyLiveExport(fx);

    // Relay 2: reserves each leg; the third leg is denied at cap and parks.
    const relay2 = await createRelay({ name: "Cap Relay", budgetCents: 20, legBudgetCents: 10 });
    assert.equal(relay2.relay.status, "active");
    const leg1 = await claimRelayRun();
    const submit1 = await api(
      fx.server.baseUrl,
      "POST",
      `/api/v1/workspaces/${fx.workspaceId}/automation-runs/${leg1.run.id}/relay-artifact`,
      { body: { leaseToken: leg1.leaseToken, content: "95" }, token: fx.runnerToken },
    );
    assert.equal(submit1.status, 200, JSON.stringify(submit1.body));
    const complete1 = await api(
      fx.server.baseUrl,
      "POST",
      `/api/v1/workspaces/${fx.workspaceId}/automation-runs/${leg1.run.id}/complete`,
      { body: { leaseToken: leg1.leaseToken, status: "succeeded" }, token: fx.runnerToken },
    );
    assert.equal(complete1.status, 200, JSON.stringify(complete1.body));

    const leg2 = await claimRelayRun();
    const submit2 = await api<{ relayStatus: string; nextLegId: string | null }>(
      fx.server.baseUrl,
      "POST",
      `/api/v1/workspaces/${fx.workspaceId}/automation-runs/${leg2.run.id}/relay-artifact`,
      { body: { leaseToken: leg2.leaseToken, content: "94" }, token: fx.runnerToken },
    );
    assert.equal(submit2.status, 200, JSON.stringify(submit2.body));
    assert.equal(submit2.body.relayStatus, "parked");
    assert.equal(submit2.body.nextLegId, null);

    const parked = await api<{ relay: any; legs: any[]; events: any[] }>(
      fx.server.baseUrl,
      "GET",
      `/api/v1/workspaces/${fx.workspaceId}/avatar-relays/${relay2.relay.id}`,
      { cookie: fx.owner.cookie },
    );
    assert.equal(parked.body.relay.status, "parked");
    assert.equal(parked.body.relay.spentCents, 20);
    assert.equal(parked.body.legs.length, 2);
    const parkEvent = parked.body.events.find((event) => event.kind === "relay_budget_parked");
    assert.equal(parkEvent?.data.reasonCode, "CAP_LIFETIME");
    const exportParked = readWorkspaceSpendExport(fx.server.repo, fx.server.config, fx.workspaceId);
    const envelope2 = exportParked.envelopes.find((e) => e.scope.kind === "relay" && e.scope.id === relay2.relay.id);
    assert.ok(envelope2);
    assert.equal(envelope2.lifetimeCap, 20);
    assert.equal(exportParked.reservations.filter((r) => r.envelopeId === envelope2.id).length, 2);
    verifyLiveExport(fx);

    // Raise the parked relay budget through approval: envelope raises once.
    const requested = await api<{ status: string; approvalId: string; approval: any }>(
      fx.server.baseUrl,
      "POST",
      `/api/v1/workspaces/${fx.workspaceId}/avatar-relays/${relay2.relay.id}/raise-budget`,
      {
        cookie: fx.owner.cookie,
        csrf: fx.owner.csrfToken,
        body: { additionalCents: 10 },
      },
    );
    assert.equal(requested.status, 202, JSON.stringify(requested.body));
    assert.equal(requested.body.approval.tool, "avatar.relay");
    const approved = await decide(fx, requested.body.approvalId, "approve");
    assert.equal(approved.status, 200, JSON.stringify(approved.body));
    assert.equal(approved.body.applied.applied, true);
    assert.equal(approved.body.applied.budgetCents, 30);
    assert.match(approved.body.applied.spendAuditHash, /^sha256:[a-f0-9]{64}$/);

    const afterRaise = await api<{ relay: any; events: any[] }>(
      fx.server.baseUrl,
      "GET",
      `/api/v1/workspaces/${fx.workspaceId}/avatar-relays/${relay2.relay.id}`,
      { cookie: fx.owner.cookie },
    );
    assert.equal(afterRaise.body.relay.status, "active");
    assert.equal(afterRaise.body.relay.budgetCents, 30);
    assert.ok(afterRaise.body.events.some((event) => event.kind === "spend_caps_raised"));
    assert.ok(afterRaise.body.events.some((event) => event.kind === "budget_raised"));
    const exportRaised = readWorkspaceSpendExport(fx.server.repo, fx.server.config, fx.workspaceId);
    const raisedEnvelope = exportRaised.envelopes.find((e) => e.id === envelope2.id);
    assert.ok(raisedEnvelope);
    assert.equal(raisedEnvelope.lifetimeCap, 30);
    assert.equal(raisedEnvelope.policyVersionHash, approved.body.applied.policyVersionHash);
    assert.ok(
      exportRaised.audit.some(
        (event) =>
          event.kind === "envelope.caps_updated" &&
          event.data.approvalId === requested.body.approvalId &&
          event.hash === approved.body.applied.spendAuditHash,
      ),
    );
    verifyLiveExport(fx);

    const stored = fx.server.repo.approvalById(requested.body.approvalId);
    assert.ok(stored);
    const replay = applyApprovedRelayAction(
      fx.server.repo,
      stored,
      new Date().toISOString(),
      fx.server.config,
    );
    assert.equal(replay.applied, false);
    assert.equal(replay.error, "already_applied");
    const finalRelay = await api<{ relay: any }>(
      fx.server.baseUrl,
      "GET",
      `/api/v1/workspaces/${fx.workspaceId}/avatar-relays/${relay2.relay.id}`,
      { cookie: fx.owner.cookie },
    );
    assert.equal(finalRelay.body.relay.budgetCents, 30);
  });
});
