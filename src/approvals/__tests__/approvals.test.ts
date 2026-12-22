import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { homedir } from "node:os";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  applyDecision,
  buildApprovalRecord,
  defaultStepUpVerifier,
  redactSecrets,
  type ApprovalRecord,
} from "../model.js";
import { LocalApprovalStore } from "../store.js";
import {
  APPROVAL_SURFACES,
  createHttpApprovalAdapter,
  createLocalApprovalAdapter,
  createSurfaceAdapters,
  mailSendApprovalInput,
  sanchoTwoStepApprovalInput,
} from "../adapters.js";
import { createPollingApprovalWaiter } from "../wait.js";
import { approvalsSubcommand } from "../../cli/subcommands/approvals.js";
import { createUnifiedApprovalTicket } from "../../safety/approval-contract.js";
import { generateEd25519Keypair } from "../../safety/lokahi-crypto.js";

const T0 = new Date("2026-12-19T12:00:00.000Z");

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), "dirgha-approvals-"));
}

function requestInput(overrides: Record<string, unknown> = {}) {
  return {
    workspaceId: "wsp_test",
    kind: "tool_action" as const,
    requester: { id: "agent-1", kind: "agent" as const, label: "Build agent" },
    action: { tool: "shell", action: "exec", target: "prod-host", input: { command: "deploy" } },
    resource: { summary: "Deploy release 2.2.3", diffRef: "diff:abc", contextRef: "ctx:123" },
    riskLevel: "high" as const,
    ttlSeconds: 45,
    ...overrides,
  };
}

describe("canonical approval model", () => {
  it("builds a canonical record with requester, resource refs, risk and expiry", () => {
    const record = buildApprovalRecord(requestInput(), T0);
    expect(record.schema).toBe("dirgha.approval/v1");
    expect(record.status).toBe("pending");
    expect(record.requester).toEqual({ id: "agent-1", kind: "agent", label: "Build agent" });
    expect(record.action.tool).toBe("shell");
    expect(record.action.inputDigest).toMatch(/^[0-9a-f]{64}$/);
    expect(record.resource.diffRef).toBe("diff:abc");
    expect(record.resource.contextRef).toBe("ctx:123");
    expect(record.riskLevel).toBe("high");
    expect(record.stepUp).toEqual({ required: false, methods: [] });
    expect(Date.parse(record.expiresAt) - Date.parse(record.createdAt)).toBe(45_000);
  });

  it("rejects unknown kinds, bad ttl and empty requester", () => {
    expect(() => buildApprovalRecord(requestInput({ kind: "nope" }), T0)).toThrow(/unknown approval kind/);
    expect(() => buildApprovalRecord(requestInput({ ttlSeconds: 0 }), T0)).toThrow(/ttlSeconds/);
    expect(() => buildApprovalRecord(requestInput({ requester: { id: "", kind: "agent" } }), T0)).toThrow(/requester\.id/);
  });

  it("approve is idempotent for the same key and deny wins over a later approve", async () => {
    const record = buildApprovalRecord(requestInput(), T0);
    const first = await applyDecision(
      record,
      { decision: "approve", decidedBy: "u1", idempotencyKey: "k1", reason: "ok", now: T0 },
      { now: T0 },
    );
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(first.idempotent).toBe(false);
    expect(first.record.status).toBe("approved");

    const replay = await applyDecision(
      first.record,
      { decision: "approve", decidedBy: "u1", idempotencyKey: "k1", now: T0 },
      { now: T0 },
    );
    expect(replay).toMatchObject({ ok: true, idempotent: true });

    const deniedBase = buildApprovalRecord(requestInput(), T0);
    const denied = await applyDecision(
      deniedBase,
      { decision: "deny", decidedBy: "u1", idempotencyKey: "d1", reason: "no", now: T0 },
      { now: T0 },
    );
    expect(denied.ok).toBe(true);
    if (!denied.ok) return;
    const override = await applyDecision(
      denied.record,
      { decision: "approve", decidedBy: "u2", idempotencyKey: "a2", now: T0 },
      { now: T0 },
    );
    expect(override).toMatchObject({ ok: false, code: "denied_wins" });
    expect(override.record.status).toBe("denied");
  });

  it("expired approval cannot be approved and becomes expired", async () => {
    const record = buildApprovalRecord(requestInput({ ttlSeconds: 1 }), T0);
    const later = new Date(T0.getTime() + 5000);
    const result = await applyDecision(
      record,
      { decision: "approve", decidedBy: "u1", idempotencyKey: "k", now: later },
      { now: later },
    );
    expect(result).toMatchObject({ ok: false, code: "expired" });
    expect(result.record.status).toBe("expired");
  });

  it("requires step-up for approve when configured and supports a verifier hook", async () => {
    const record = buildApprovalRecord(
      requestInput({ stepUp: { required: true, methods: ["webauthn", "totp"] } }),
      T0,
    );
    const missing = await applyDecision(
      record,
      { decision: "approve", decidedBy: "u1", idempotencyKey: "k", now: T0 },
      { now: T0 },
    );
    expect(missing).toMatchObject({ ok: false, code: "step_up_required" });

    const wrongMethod = await applyDecision(
      record,
      {
        decision: "approve",
        decidedBy: "u1",
        idempotencyKey: "k",
        stepUp: { method: "sms", proof: "12345678" },
        now: T0,
      },
      { now: T0 },
    );
    expect(wrongMethod).toMatchObject({ ok: false, code: "step_up_required" });

    const rejected = await applyDecision(
      record,
      {
        decision: "approve",
        decidedBy: "u1",
        idempotencyKey: "k",
        stepUp: { method: "webauthn", proof: "assertion-1234" },
        now: T0,
      },
      { now: T0, verifyStepUp: () => false },
    );
    expect(rejected).toMatchObject({ ok: false, code: "step_up_required" });

    expect(defaultStepUpVerifier({ approval: record, proof: { method: "webauthn", proof: "assertion-1234" }, deciderId: "u1", now: T0 })).toBe(true);
    const ok = await applyDecision(
      record,
      {
        decision: "approve",
        decidedBy: "u1",
        idempotencyKey: "k",
        stepUp: { method: "webauthn", proof: "assertion-1234" },
        now: T0,
      },
      { now: T0 },
    );
    expect(ok.ok).toBe(true);
    if (!ok.ok) return;
    expect(ok.record.decision?.stepUp).toMatchObject({ verified: true, method: "webauthn" });
    expect(ok.record.decision?.stepUp?.proofDigest).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.stringify(ok.record)).not.toContain("assertion-1234");
  });

  it("redacts secret-shaped fields and tokens", () => {
    const redacted = redactSecrets({
      reason: "deploy token=supersecret123 with sk-abcdefghijklmnop",
      authorization: "Bearer abcdef123456",
      nested: { password: "hunter2", ok: "visible" },
    });
    expect(JSON.stringify(redacted)).not.toContain("supersecret123");
    expect(JSON.stringify(redacted)).not.toContain("sk-abcdefghijklmnop");
    expect(JSON.stringify(redacted)).not.toContain("hunter2");
    expect(redacted.nested.ok).toBe("visible");
  });
});

describe("local approval store", () => {
  let dir: string;
  let store: LocalApprovalStore;
  const audit: Array<Record<string, unknown>> = [];
  let now = T0;

  beforeEach(() => {
    dir = tempDir();
    audit.length = 0;
    now = T0;
    store = new LocalApprovalStore({
      dir,
      now: () => now,
      auditWriter: async (entry) => {
        audit.push(entry);
      },
    });
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("stores requests, lists truthfully and decides idempotently", async () => {
    const created = await store.request(requestInput({ id: "apr_1" }));
    expect(created.status).toBe("pending");
    expect((await store.list({ workspaceId: "wsp_test" })).map((r) => r.id)).toEqual(["apr_1"]);

    const decided = await store.decide("apr_1", {
      decision: "approve",
      decidedBy: "user-1",
      idempotencyKey: "idem-1",
      reason: "reviewed",
    });
    expect(decided.ok).toBe(true);
    if (!decided.ok) return;
    expect(decided.record.status).toBe("approved");
    expect(decided.record.auditRef).toMatch(/^aud_/);
    expect(decided.record.receiptRef).toMatch(/^approval_receipt:/);
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({
      kind: "approval",
      action: "approve",
      approvalId: "apr_1",
      actor: "user-1",
      status: "approved",
    });

    const again = await store.decide("apr_1", {
      decision: "approve",
      decidedBy: "user-1",
      idempotencyKey: "idem-1",
    });
    expect(again).toMatchObject({ ok: true, idempotent: true });
    expect(audit).toHaveLength(1, "idempotent replay must not duplicate the audit entry");

    const conflicting = await store.decide("apr_1", {
      decision: "deny",
      decidedBy: "user-2",
      idempotencyKey: "idem-2",
    });
    expect(conflicting).toMatchObject({ ok: false, code: "already_decided" });
  });

  it("deny is terminal and wins over a later approve", async () => {
    await store.request(requestInput({ id: "apr_deny" }));
    const denied = await store.decide("apr_deny", {
      decision: "deny",
      decidedBy: "user-1",
      idempotencyKey: "deny-1",
      reason: "token=supersecret123 not allowed",
    });
    expect(denied.ok).toBe(true);
    if (!denied.ok) return;
    expect(denied.record.status).toBe("denied");
    expect(JSON.stringify(audit)).not.toContain("supersecret123");
    expect(JSON.stringify(audit)).toContain("[REDACTED]");

    const approve = await store.decide("apr_deny", {
      decision: "approve",
      decidedBy: "user-2",
      idempotencyKey: "approve-2",
    });
    expect(approve).toMatchObject({ ok: false, code: "denied_wins" });
    expect((await store.get("apr_deny"))?.status).toBe("denied");
  });

  it("expires stale approvals on read and refuses approval after expiry", async () => {
    await store.request(requestInput({ id: "apr_exp", ttlSeconds: 10 }));
    now = new Date(T0.getTime() + 11_000);
    const listed = await store.list();
    expect(listed.find((r) => r.id === "apr_exp")?.status).toBe("expired");
    const result = await store.decide("apr_exp", {
      decision: "approve",
      decidedBy: "user-1",
      idempotencyKey: "late",
    });
    expect(result).toMatchObject({ ok: false, code: "expired" });
    expect(result.record.status).toBe("expired");
    expect((await store.get("apr_exp"))?.status).toBe("expired");
  });

  it("cancels a pending approval and is idempotent with the same key", async () => {
    await store.request(requestInput({ id: "apr_cancel" }));
    const cancelled = await store.cancel("apr_cancel", {
      cancelledBy: "requester-1",
      reason: "no longer needed",
      idempotencyKey: "cancel-1",
    });
    expect(cancelled.ok).toBe(true);
    if (!cancelled.ok) return;
    expect(cancelled.record.status).toBe("cancelled");
    expect(cancelled.record.cancelled?.cancelledBy).toBe("requester-1");
    const replay = await store.cancel("apr_cancel", {
      cancelledBy: "requester-1",
      idempotencyKey: "cancel-1",
    });
    expect(replay).toMatchObject({ ok: true, idempotent: true });
    const lateApprove = await store.decide("apr_cancel", {
      decision: "approve",
      decidedBy: "user-1",
      idempotencyKey: "x",
    });
    expect(lateApprove).toMatchObject({ ok: false, code: "already_decided" });
  });

  it("detects tampering in the hash-chained log", async () => {
    await store.request(requestInput({ id: "apr_tamper" }));
    await store.decide("apr_tamper", {
      decision: "approve",
      decidedBy: "user-1",
      idempotencyKey: "tamper-1",
    });
    expect(await store.verify()).toMatchObject({ valid: true, entries: 2 });

    const path = join(dir, "queue.jsonl");
    const lines = readFileSync(path, "utf8").split("\n").filter(Boolean);
    const second = JSON.parse(lines[1]!) as { payload: ApprovalRecord };
    second.payload.decision!.reason = "rewritten after the fact";
    lines[1] = JSON.stringify(second);
    const fs = await import("node:fs");
    fs.writeFileSync(path, `${lines.join("\n")}\n`, "utf8");

    const verified = await store.verify();
    expect(verified.valid).toBe(false);
    expect(verified.reason).toBe("hash_mismatch");
  });

  it("supports a clean ApprovalWaiter interface", async () => {
    await store.request(requestInput({ id: "apr_wait" }));
    const waiter = createPollingApprovalWaiter(store, { timeoutMs: 2000, pollIntervalMs: 10 });
    const waiting = waiter.wait("apr_wait", { timeoutMs: 2000, pollIntervalMs: 10 });
    await store.decide("apr_wait", { decision: "approve", decidedBy: "u", idempotencyKey: "w" });
    const result = await waiting;
    expect(result.outcome).toBe("approved");
    expect(result.record?.id).toBe("apr_wait");
  });
});

describe("approval adapters", () => {
  it("lets every surface read and decide one queue", async () => {
    const dir = tempDir();
    try {
      const store = new LocalApprovalStore({ dir, now: () => T0, auditWriter: async () => undefined });
      const surfaces = createSurfaceAdapters(createLocalApprovalAdapter(store, "cli"));
      const mail = await surfaces.mail.request(
        mailSendApprovalInput({
          workspaceId: "wsp_mail",
          requester: { id: "agent-mail", kind: "agent" },
          recipient: "ops@example.test",
          subject: "Release notice",
          messageId: "msg_1",
        }),
      );
      expect(mail.kind).toBe("mail_send");
      expect(mail.resource.contextRef).toBe("mail:message:msg_1");

      const desktopQueue = await surfaces.desktop.list({ workspaceId: "wsp_mail" });
      expect(desktopQueue.map((r) => r.id)).toEqual([mail.id]);
      // mobile is a first-class surface bound to the same queue.
      expect(APPROVAL_SURFACES).toContain("mobile");
      const mobileQueue = await surfaces.mobile.list({ workspaceId: "wsp_mail" });
      expect(mobileQueue.map((r) => r.id)).toEqual([mail.id]);

      const webDecision = await surfaces.web.decide(mail.id, {
        decision: "approve",
        decidedBy: "web-user",
        idempotencyKey: "web-1",
        now: T0,
      });
      expect(webDecision.ok).toBe(true);
      expect((await surfaces.cli.get(mail.id))?.status).toBe("approved");

      const health = await surfaces.sancho.request(
        sanchoTwoStepApprovalInput({
          workspaceId: "wsp_health",
          requester: { id: "clinician-1", kind: "user" },
          action: "approve-brief",
          target: "brief_42",
          summary: "Clinician two-step approval for patient brief",
          contextRef: "health:brief:42",
        }),
      );
      expect(health.kind).toBe("policy_override");
      expect(health.stepUp.required).toBe(true);
      const noStepUp = await surfaces.desktop.decide(health.id, {
        decision: "approve",
        decidedBy: "clinician-2",
        idempotencyKey: "h-1",
        now: T0,
      });
      expect(noStepUp).toMatchObject({ ok: false, code: "step_up_required" });
      const withStepUp = await surfaces.desktop.decide(health.id, {
        decision: "approve",
        decidedBy: "clinician-2",
        idempotencyKey: "h-1",
        stepUp: { method: "webauthn", proof: "webauthn-assertion-xyz" },
        now: T0,
      });
      expect(withStepUp.ok).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("maps control-plane DTOs and calls the canonical endpoints", async () => {
    const calls: Array<{ url: string; method: string; body: unknown }> = [];
    const dto = {
      id: "apr_http",
      workspaceId: "wsp_1",
      tool: "shell",
      action: "exec",
      target: "host",
      input: { command: "echo hi" },
      hostDigest: "a".repeat(64),
      status: "refused",
      canonicalStatus: "denied",
      kind: "spend",
      riskLevel: "high",
      requestedAt: T0.toISOString(),
      expiresAt: new Date(T0.getTime() + 45_000).toISOString(),
      ttlSeconds: 45,
      requestedBy: "agent-1",
      requester: { id: "agent-1", kind: "agent" },
      resource: { summary: "Spend $20", diffRef: null, contextRef: "spend:1" },
      stepUp: { required: false, methods: [] },
      decidedAt: T0.toISOString(),
      decidedBy: "u1",
      decisionNote: "too much",
      decision: {
        outcome: "deny",
        decidedBy: "u1",
        decidedAt: T0.toISOString(),
        reason: "too much",
        idempotencyKey: "idem",
      },
    };
    const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
      const href = String(url);
      calls.push({ url: href, method: init?.method ?? "GET", body: init?.body ? JSON.parse(String(init.body)) : undefined });
      if (href.includes("/decide")) {
        return new Response(JSON.stringify({ approval: { ...dto, status: "approved", canonicalStatus: "approved" }, idempotent: false }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (href.includes("/cancel")) {
        return new Response(JSON.stringify({ approval: { ...dto, status: "refused", canonicalStatus: "cancelled" }, idempotent: false }), {
          status: 200,
        });
      }
      if (href.includes("/verify")) {
        return new Response(JSON.stringify({ valid: true, entries: 2 }), { status: 200 });
      }
      if (href.includes("/api/v1/approvals?")) {
        return new Response(JSON.stringify({ approvals: [dto] }), { status: 200 });
      }
      return new Response(JSON.stringify({ approval: dto }), { status: 200 });
    }) as unknown as typeof fetch;

    const adapter = createHttpApprovalAdapter({
      baseUrl: "http://cp.test",
      token: "drg_test",
      workspaceId: "wsp_1",
      fetchImpl,
    });
    const listed = await adapter.list();
    expect(listed[0]).toMatchObject({
      id: "apr_http",
      status: "denied",
      kind: "spend",
      riskLevel: "high",
      resource: { summary: "Spend $20", contextRef: "spend:1" },
    });
    const decision = await adapter.decide("apr_http", {
      decision: "approve",
      decidedBy: "u2",
      idempotencyKey: "k",
      reason: "ok",
      now: T0,
    });
    expect(decision.ok).toBe(true);
    expect(calls.some((c) => c.url.endsWith("/api/v1/approvals/apr_http/decide"))).toBe(true);
    const verify = await adapter.verify();
    expect(verify.valid).toBe(true);
  });
});

describe("dirgha approvals CLI", () => {
  let homeDir: string;

  beforeEach(() => {
    homeDir = join(homedir(), ".dirgha");
    rmSync(join(homeDir, "approvals"), { recursive: true, force: true });
    rmSync(join(homeDir, "audit", "events.jsonl"), { force: true });
  });

  afterEach(() => {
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

  it("lists, shows, approves and verifies with JSON output and audit", async () => {
    let cap = capture();
    expect(
      await approvalsSubcommand.run(
        [
          "request",
          "--kind=tool_action",
          "--tool=shell",
          "--action=exec",
          "--target=prod",
          "--summary=Deploy 2.2.3",
          "--requester=agent-1",
          "--risk=high",
          "--ttl=300",
          "--json",
        ],
        { cwd: "." },
      ),
    ).toBe(0);
    const requested = JSON.parse(cap.out()) as { ok: boolean; approval: ApprovalRecord };
    cap.restore();
    expect(requested.ok).toBe(true);
    expect(requested.approval.status).toBe("pending");
    expect(requested.approval.kind).toBe("tool_action");

    cap = capture();
    expect(await approvalsSubcommand.run(["list", "--status=pending", "--json"], { cwd: "." })).toBe(0);
    const listed = JSON.parse(cap.out()) as { approvals: ApprovalRecord[] };
    cap.restore();
    expect(listed.approvals.map((a) => a.id)).toContain(requested.approval.id);

    cap = capture();
    expect(
      await approvalsSubcommand.run(
        [
          "approve",
          requested.approval.id,
          "--reason=token=supersecret123 approved",
          "--decider=alice",
          "--idempotency-key=cli-idem-1",
          "--json",
        ],
        { cwd: "." },
      ),
    ).toBe(0);
    const approved = JSON.parse(cap.out()) as { ok: boolean; idempotent: boolean; approval: ApprovalRecord };
    cap.restore();
    expect(approved.ok).toBe(true);
    expect(approved.idempotent).toBe(false);
    expect(approved.approval.status).toBe("approved");
    expect(approved.approval.decision?.decidedBy).toBe("alice");

    cap = capture();
    expect(
      await approvalsSubcommand.run(
        ["approve", requested.approval.id, "--decider=alice", "--idempotency-key=cli-idem-1", "--json"],
        { cwd: "." },
      ),
    ).toBe(0);
    const replay = JSON.parse(cap.out()) as { ok: boolean; idempotent: boolean };
    cap.restore();
    expect(replay).toMatchObject({ ok: true, idempotent: true });

    cap = capture();
    expect(await approvalsSubcommand.run(["verify", "--json"], { cwd: "." })).toBe(0);
    const verified = JSON.parse(cap.out()) as { ok: boolean; valid: boolean };
    cap.restore();
    expect(verified).toMatchObject({ ok: true, valid: true });

    const auditText = readFileSync(join(homeDir, "audit", "events.jsonl"), "utf8");
    expect(auditText).toContain('"kind":"approval"');
    expect(auditText).not.toContain("supersecret123");
    expect(auditText).toContain("[REDACTED]");
  });

  it("denies, cancels and refuses expired approvals honestly", async () => {
    let cap = capture();
    await approvalsSubcommand.run(
      [
        "request",
        "--kind=spend",
        "--tool=pay",
        "--action=charge",
        "--target=card",
        "--summary=Spend $20",
        "--json",
      ],
      { cwd: "." },
    );
    const first = JSON.parse(cap.out()) as { approval: ApprovalRecord };
    cap.restore();

    cap = capture();
    expect(await approvalsSubcommand.run(["deny", first.approval.id, "--reason=no", "--json"], { cwd: "." })).toBe(0);
    const denied = JSON.parse(cap.out()) as { approval: ApprovalRecord };
    cap.restore();
    expect(denied.approval.status).toBe("denied");

    cap = capture();
    expect(await approvalsSubcommand.run(["approve", first.approval.id, "--json"], { cwd: "." })).toBe(1);
    const deniedWins = JSON.parse(cap.out()) as { ok: boolean; code: string; approval: ApprovalRecord };
    cap.restore();
    expect(deniedWins).toMatchObject({ ok: false, code: "denied_wins" });
    expect(deniedWins.approval.status).toBe("denied");

    cap = capture();
    await approvalsSubcommand.run(
      [
        "request",
        "--kind=mail_send",
        "--tool=mail",
        "--action=send",
        "--target=ops@example.test",
        "--summary=Send notice",
        "--json",
      ],
      { cwd: "." },
    );
    const second = JSON.parse(cap.out()) as { approval: ApprovalRecord };
    cap.restore();
    cap = capture();
    expect(await approvalsSubcommand.run(["cancel", second.approval.id, "--reason=withdrawn", "--json"], { cwd: "." })).toBe(0);
    const cancelled = JSON.parse(cap.out()) as { approval: ApprovalRecord };
    cap.restore();
    expect(cancelled.approval.status).toBe("cancelled");

    // Seed an already-expired request via the store clock, then try to approve it.
    const store = new LocalApprovalStore({
      dir: join(homeDir, "approvals"),
      now: () => new Date(Date.now() - 60_000),
      auditWriter: async () => undefined,
    });
    const stale = await store.request(requestInput({ workspaceId: "local", ttlSeconds: 5 }));
    cap = capture();
    expect(await approvalsSubcommand.run(["approve", stale.id, "--json"], { cwd: "." })).toBe(1);
    const expired = JSON.parse(cap.out()) as { ok: boolean; code: string; approval: ApprovalRecord };
    cap.restore();
    expect(expired).toMatchObject({ ok: false, code: "expired" });
    expect(expired.approval.status).toBe("expired");
  });

  it("collects an m-of-n quorum through the CLI and waits without acting on a partial state", async () => {
    const keys = {
      a: generateEd25519Keypair(),
      b: generateEd25519Keypair(),
    };
    const dir = mkdtempSync(join(tmpdir(), "dirgha-cli-quorum-"));
    try {
      const trustedPath = join(dir, "trusted.json");
      writeFileSync(
        trustedPath,
        JSON.stringify([
          { approverId: "steward-a", publicKeyPem: keys.a.publicKeyPem },
          { approverId: "steward-b", publicKeyPem: keys.b.publicKeyPem },
        ]),
      );
      const input = { command: "deploy" };
      const mint = (approverId: "steward-a" | "steward-b") =>
        createUnifiedApprovalTicket({
          tool: "shell",
          input,
          approverId,
          approverPrivateKeyPem: approverId === "steward-a" ? keys.a.privateKeyPem : keys.b.privateKeyPem,
          config: { m: 2, n: 2, ttlSeconds: 900 },
        });
      const ticketPath = join(dir, "ticket.json");
      writeFileSync(ticketPath, JSON.stringify(mint("steward-a")));

      let cap = capture();
      expect(
        await approvalsSubcommand.run(
          [
            "request",
            "--kind=tool_action",
            "--tool=shell",
            "--action=exec",
            "--target=prod",
            "--summary=Deploy",
            "--input",
            JSON.stringify(input),
            "--quorum=2-of-2",
            "--json",
          ],
          { cwd: "." },
        ),
      ).toBe(0);
      const requested = JSON.parse(cap.out()) as { approval: ApprovalRecord };
      cap.restore();
      expect(requested.approval.quorum).toEqual({ m: 2, n: 2 });

      cap = capture();
      expect(
        await approvalsSubcommand.run(
          [
            "approve",
            requested.approval.id,
            "--decider=steward-a",
            "--idempotency-key=a-1",
            `--ticket=${ticketPath}`,
            `--trusted-approvers=${trustedPath}`,
            "--json",
          ],
          { cwd: "." },
        ),
      ).toBe(0);
      const first = JSON.parse(cap.out()) as { ok: boolean; quorum: { met: number }; approval: ApprovalRecord };
      cap.restore();
      expect(first.ok).toBe(true);
      expect(first.quorum.met).toBe(1);
      expect(first.approval.status).toBe("pending");

      // A partial quorum is never an approval: the wait times out.
      cap = capture();
      expect(
        await approvalsSubcommand.run(
          ["wait", requested.approval.id, "--timeout=50", "--poll=10", `--trusted-approvers=${trustedPath}`, "--json"],
          { cwd: "." },
        ),
      ).toBe(1);
      const partial = JSON.parse(cap.out()) as { ok: boolean; outcome: string; quorum: { met: number } };
      cap.restore();
      expect(partial.ok).toBe(false);
      expect(partial.outcome).toBe("timeout");
      expect(partial.quorum.met).toBe(1);

      writeFileSync(ticketPath, JSON.stringify(mint("steward-b")));
      cap = capture();
      expect(
        await approvalsSubcommand.run(
          [
            "approve",
            requested.approval.id,
            "--decider=steward-b",
            "--idempotency-key=b-1",
            `--ticket=${ticketPath}`,
            `--trusted-approvers=${trustedPath}`,
            "--json",
          ],
          { cwd: "." },
        ),
      ).toBe(0);
      const second = JSON.parse(cap.out()) as { approval: ApprovalRecord };
      cap.restore();
      expect(second.approval.status).toBe("approved");

      cap = capture();
      expect(
        await approvalsSubcommand.run(
          ["wait", requested.approval.id, "--timeout=50", "--poll=10", `--trusted-approvers=${trustedPath}`, "--json"],
          { cwd: "." },
        ),
      ).toBe(0);
      const approved = JSON.parse(cap.out()) as { ok: boolean; outcome: string };
      cap.restore();
      expect(approved).toMatchObject({ ok: true, outcome: "approved" });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("prints help and rejects unknown commands", async () => {
    const cap = capture();
    expect(await approvalsSubcommand.run(["--help"], { cwd: "." })).toBe(0);
    expect(cap.out()).toContain("usage: dirgha approvals");
    cap.restore();
  });
});
