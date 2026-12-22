import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LocalApprovalStore } from "../store.js";
import {
  DEFAULT_STEP_UP_TTL_SECONDS,
  StepUpGrantStore,
  stepUpPolicyFromEnv,
} from "../stepup.js";
import type { ApprovalRecord } from "../model.js";
import { approvalsSubcommand } from "../../cli/subcommands/approvals.js";

const T0 = new Date("2026-12-19T12:00:00.000Z");

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), "dirgha-stepup-"));
}

function requestInput(overrides: Record<string, unknown> = {}) {
  return {
    workspaceId: "wsp_test",
    kind: "spend" as const,
    requester: { id: "agent-1", kind: "agent" as const },
    action: { tool: "pay", action: "charge", target: "card", input: { amount: 20 } },
    resource: { summary: "Spend $20" },
    riskLevel: "high" as const,
    ttlSeconds: 3600,
    ...overrides,
  };
}

describe("local step-up re-authentication", () => {
  let dir: string;
  let now = T0;
  const audit: Array<Record<string, unknown>> = [];
  let store: LocalApprovalStore;

  beforeEach(() => {
    dir = tempDir();
    now = T0;
    audit.length = 0;
    store = new LocalApprovalStore({
      dir,
      now: () => now,
      auditWriter: async (entry) => {
        audit.push(entry);
      },
      stepUpPolicy: { highRiskKinds: ["spend", "release", "policy_override", "data_export"], methods: ["local-confirm"] },
    });
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  async function spendRequest(id: string): Promise<ApprovalRecord> {
    return store.request(requestInput({ id }));
  }

  it("refuses a high-risk approve without a fresh step-up and leaves the record pending", async () => {
    const record = await spendRequest("apr_spend1");
    const result = await store.decide(record.id, {
      decision: "approve",
      decidedBy: "alice",
      idempotencyKey: "k1",
      now: T0,
    });
    expect(result).toMatchObject({ ok: false, code: "step_up_required" });
    expect((await store.get(record.id))?.status).toBe("pending");
    expect(audit.some((entry) => entry.action === "approve")).toBe(false);
  });

  it("allows the approve after an action-bound step-up and records the verified method", async () => {
    const record = await spendRequest("apr_spend2");
    const grant = await store.stepUp({
      operatorId: "alice",
      scope: "action",
      approvalId: record.id,
      confirmation: { source: "flag" },
      now: T0,
    });
    const result = await store.decide(record.id, {
      decision: "approve",
      decidedBy: "alice",
      idempotencyKey: "k2",
      now: new Date(T0.getTime() + 5_000),
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.record.status).toBe("approved");
    expect(result.record.decision?.stepUp).toMatchObject({ verified: true, method: "local-confirm" });
    expect(result.record.decision?.stepUp?.proofDigest).toMatch(/^[0-9a-f]{64}$/);
    expect(grant.actionDigest).toMatch(/^[0-9a-f]{64}$/);
  });

  it("refuses an expired grant", async () => {
    const record = await spendRequest("apr_spend3");
    await store.stepUp({
      operatorId: "alice",
      scope: "action",
      approvalId: record.id,
      ttlSeconds: 30,
      confirmation: { source: "flag" },
      now: T0,
    });
    now = new Date(T0.getTime() + 31_000);
    const result = await store.decide(record.id, {
      decision: "approve",
      decidedBy: "alice",
      idempotencyKey: "k3",
      now,
    });
    expect(result).toMatchObject({ ok: false, code: "step_up_required" });
  });

  it("leaves non-high-risk approvals unchanged", async () => {
    const record = await store.request(
      requestInput({ id: "apr_tool", kind: "tool_action", action: { tool: "shell", action: "exec", target: "host", input: { command: "ls" } } }),
    );
    const result = await store.decide(record.id, {
      decision: "approve",
      decidedBy: "alice",
      idempotencyKey: "k4",
      now: T0,
    });
    expect(result.ok).toBe(true);
  });

  it("never weakens the deny path: a high-risk deny needs no step-up and stays final", async () => {
    const record = await spendRequest("apr_spend4");
    const denied = await store.decide(record.id, {
      decision: "deny",
      decidedBy: "alice",
      idempotencyKey: "k5",
      now: T0,
    });
    expect(denied.ok).toBe(true);
    const again = await store.decide(record.id, {
      decision: "approve",
      decidedBy: "alice",
      idempotencyKey: "k6",
      now: T0,
    });
    expect(again).toMatchObject({ ok: false, code: "denied_wins" });
  });

  it("binds an action grant to one approval: it cannot authorise another", async () => {
    const first = await spendRequest("apr_a");
    const second = await spendRequest("apr_b");
    await store.stepUp({
      operatorId: "alice",
      scope: "action",
      approvalId: first.id,
      confirmation: { source: "flag" },
      now: T0,
    });
    expect(
      await store.decide(second.id, { decision: "approve", decidedBy: "alice", idempotencyKey: "k7", now: T0 }),
    ).toMatchObject({ ok: false, code: "step_up_required" });
    expect(
      await store.decide(first.id, { decision: "approve", decidedBy: "alice", idempotencyKey: "k8", now: T0 }),
    ).toMatchObject({ ok: true });
  });

  it("accepts a short session grant only for the operator who recorded it", async () => {
    const record = await spendRequest("apr_spend5");
    await store.stepUp({
      operatorId: "alice",
      scope: "session",
      confirmation: { source: "flag" },
      now: T0,
    });
    expect(
      await store.decide(record.id, { decision: "approve", decidedBy: "bob", idempotencyKey: "k9", now: T0 }),
    ).toMatchObject({ ok: false, code: "step_up_required" });
    expect(
      await store.decide(record.id, { decision: "approve", decidedBy: "alice", idempotencyKey: "k10", now: T0 }),
    ).toMatchObject({ ok: true });
  });

  it("persists grants across a restart within the TTL", async () => {
    const record = await spendRequest("apr_restart");
    await store.stepUp({
      operatorId: "alice",
      scope: "action",
      approvalId: record.id,
      confirmation: { source: "flag" },
      now: T0,
    });
    const restarted = new LocalApprovalStore({
      dir,
      now: () => new Date(T0.getTime() + 10_000),
      auditWriter: async () => undefined,
      stepUpPolicy: { highRiskKinds: ["spend"], methods: ["local-confirm"] },
    });
    const result = await restarted.decide(record.id, {
      decision: "approve",
      decidedBy: "alice",
      idempotencyKey: "k11",
      now: new Date(T0.getTime() + 10_000),
    });
    expect(result.ok).toBe(true);
  });

  it("fails closed on a tampered grant log", async () => {
    const record = await spendRequest("apr_tamper");
    await store.stepUp({
      operatorId: "alice",
      scope: "action",
      approvalId: record.id,
      confirmation: { source: "flag" },
      now: T0,
    });
    const logPath = join(dir, "step-up.jsonl");
    const text = readFileSync(logPath, "utf8");
    writeFileSync(logPath, text.replace(/"grantId":"sug_/, '"grantId":"sux_'), "utf8");
    expect(
      await store.decide(record.id, { decision: "approve", decidedBy: "alice", idempotencyKey: "k12", now: T0 }),
    ).toMatchObject({ ok: false, code: "step_up_required" });
    expect((await store.verifyStepUpLog()).valid).toBe(false);
  });

  it("reads the policy from the environment conservatively", () => {
    expect(stepUpPolicyFromEnv({}).highRiskKinds).toContain("spend");
    expect(stepUpPolicyFromEnv({}).ttlSeconds).toBe(DEFAULT_STEP_UP_TTL_SECONDS);
    expect(stepUpPolicyFromEnv({ DIRGHA_APPROVAL_STEP_UP_KINDS: "none" }).highRiskKinds).toEqual([]);
    expect(stepUpPolicyFromEnv({ DIRGHA_APPROVAL_STEP_UP_KINDS: "spend,other" }).highRiskKinds).toContain("release");
    expect(stepUpPolicyFromEnv({ DIRGHA_APPROVAL_STEP_UP_TTL: "60" }).ttlSeconds).toBe(60);
    expect(stepUpPolicyFromEnv({ DIRGHA_APPROVAL_STEP_UP_TTL: "99999" }).ttlSeconds).toBe(300);
  });

  it("rejects an invalid TTL and a disallowed method", async () => {
    await expect(
      store.stepUp({ operatorId: "alice", confirmation: { source: "flag" }, ttlSeconds: 0, now: T0 }),
    ).rejects.toThrow(/ttl/);
    await expect(
      store.stepUp({ operatorId: "alice", method: "webauthn", confirmation: { source: "flag" }, now: T0 }),
    ).rejects.toThrow(/not allowed/);
  });
});

describe("dirgha approvals step-up CLI", () => {
  let dir: string;

  beforeEach(() => {
    dir = tempDir();
    vi.stubEnv("DIRGHA_APPROVALS_DIR", dir);
    vi.stubEnv("DIRGHA_APPROVAL_STEP_UP_KINDS", "spend");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  function capture() {
    const out: string[] = [];
    const err: string[] = [];
    const so = vi.spyOn(process.stdout, "write").mockImplementation((chunk: unknown) => {
      out.push(String(chunk));
      return true;
    });
    const se = vi.spyOn(process.stderr, "write").mockImplementation((chunk: unknown) => {
      err.push(String(chunk));
      return true;
    });
    return {
      out: () => out.join(""),
      err: () => err.join(""),
      restore() {
        so.mockRestore();
        se.mockRestore();
      },
    };
  }

  it("requires --confirm, then lets a spend approve through with exit codes", async () => {
    let cap = capture();
    expect(
      await approvalsSubcommand.run(
        ["request", "--kind=spend", "--tool=pay", "--action=charge", "--target=card", "--summary=Spend $20", "--ttl=600", "--json"],
        { cwd: "." },
      ),
    ).toBe(0);
    const requested = JSON.parse(cap.out()) as { approval: ApprovalRecord };
    cap.restore();

    cap = capture();
    expect(
      await approvalsSubcommand.run(["approve", requested.approval.id, "--decider=alice", "--json"], { cwd: "." }),
    ).toBe(1);
    expect(JSON.parse(cap.out())).toMatchObject({ ok: false, code: "step_up_required" });
    cap.restore();

    cap = capture();
    expect(
      await approvalsSubcommand.run(
        ["step-up", `--for=${requested.approval.id}`, "--operator=alice"],
        { cwd: "." },
      ),
    ).toBe(1);
    expect(cap.err()).toMatch(/--confirm/);
    cap.restore();

    cap = capture();
    expect(
      await approvalsSubcommand.run(
        ["step-up", `--for=${requested.approval.id}`, "--operator=alice", "--confirm", "--json"],
        { cwd: "." },
      ),
    ).toBe(0);
    const grant = JSON.parse(cap.out()) as { ok: boolean; stepUp: { grantId: string; scope: string } };
    expect(grant.ok).toBe(true);
    expect(grant.stepUp.scope).toBe("action");
    expect(grant.stepUp.grantId).toMatch(/^sug_/);
    cap.restore();

    cap = capture();
    expect(
      await approvalsSubcommand.run(["approve", requested.approval.id, "--decider=alice", "--json"], { cwd: "." }),
    ).toBe(0);
    expect(JSON.parse(cap.out())).toMatchObject({ ok: true, approval: { status: "approved" } });
    cap.restore();

    // The grant log stays verifiable after the CLI wrote it.
    const grantStore = new StepUpGrantStore({ dir });
    expect((await grantStore.verify()).valid).toBe(true);
  });
});
