/**
 * Mail approval wiring — full flow over the real local approval store.
 *
 * create request → approve → adapter sends through a fake client → decision and
 * outcome receipts verify offline. Recipient binding is proved both ways: a
 * different recipient or body digest is refused before the client is called.
 *
 * Offline and deterministic: no network, no credentials.
 */

import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { actionInputDigest } from "../../approvals/model.js";
import { createLocalApprovalAdapter } from "../../approvals/adapters.js";
import { LocalApprovalStore } from "../../approvals/store.js";
import { AdapterApprovalRequestError } from "../../approvals/request-binding.js";
import { createGuard } from "../../safety/guard/index.js";
import {
  toPrivateKeyObject,
  toPublicKeyObject,
  verifyReceipt,
} from "../../receipts/index.js";
import {
  computeMailBodyDigest,
  computeMailIntentDigest,
  createMailAdapter,
  mailActionInput,
  type MailAdapter,
} from "../mail-adapter.js";
import { requestMailApproval } from "../approval-request.js";
import { createFakeMailClient } from "../mail-client.js";
import type { MailIntent } from "../types.js";

const T0 = new Date("2026-12-22T11:00:00.000Z");
const KEY_ID = "mail-wiring-2026";
const seed = Buffer.alloc(32, 0x4e);
const privateKey = toPrivateKeyObject(seed);
const publicKey = toPublicKeyObject(privateKey);

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "dirgha-mail-wiring-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function intent(overrides: Partial<MailIntent> = {}): MailIntent {
  return {
    workspaceId: "wsp_mail_wiring",
    requester: { id: "avatar-nova", kind: "avatar", label: "Nova" },
    recipient: "ops@example.test",
    subject: "Release notice",
    bodyDigest: computeMailBodyDigest("The 2.2.8 release is out."),
    attachments: [computeMailBodyDigest("changelog")],
    purpose: "Notify the operations list about the release",
    ...overrides,
  };
}

function makeGuard(): ReturnType<typeof createGuard> {
  const dir = makeTempDir();
  return createGuard({
    cwd: dir,
    includeBuiltins: false,
    homeDir: dir,
    userFile: join(dir, "permissions.json"),
    projectFile: join(dir, "project-permissions.json"),
    rules: [
      { id: "mail.wiring.allow", action: "network", resource: "*", effect: "allow", reason: "test allow" },
    ],
  });
}

function makeStore(now: () => Date): LocalApprovalStore {
  return new LocalApprovalStore({
    dir: makeTempDir(),
    now,
    auditWriter: async () => undefined,
    // Mail is not kind-escalated by default; explicit record step-up still applies.
    stepUpPolicy: { highRiskKinds: [], methods: ["local-confirm"] },
  });
}

function recordingSink() {
  const written: Array<{ kind: string; stage: string }> = [];
  return {
    written,
    async write(receipt: { kind: string }, meta: { stage: string }) {
      written.push({ kind: receipt.kind, stage: meta.stage });
    },
  };
}

function adapter(
  approvals: ReturnType<typeof createLocalApprovalAdapter>,
  client: ReturnType<typeof createFakeMailClient>,
  now: () => Date,
  sink = recordingSink(),
): MailAdapter {
  return createMailAdapter({
    guard: makeGuard(),
    approvals,
    client,
    signer: { keyId: KEY_ID, privateKey },
    receipts: sink,
    now,
  });
}

describe("mail approval wiring — full flow", () => {
  it("creates the exact mail_send request, approves it, sends and receipts offline", async () => {
    const now = () => T0;
    const store = makeStore(now);
    const approvals = createLocalApprovalAdapter(store, "mail");
    const mail = intent();

    const request = await requestMailApproval(mail, { approvals, now: T0 });
    expect(request.schema).toBe("dirgha.adapter-approval-request/v1");
    expect(request.record.status).toBe("pending");
    expect(request.record.kind).toBe("mail_send");
    expect(request.record.action).toMatchObject({
      tool: "mail",
      action: "send",
      target: mail.recipient,
    });
    // Recipient binding: the record target and input digest carry the recipient.
    expect(request.actionDigest).toBe(actionInputDigest(mailActionInput(mail)));
    expect(request.record.action.inputDigest).toBe(request.actionDigest);
    expect(request.intentDigest).toBe(computeMailIntentDigest(mail));

    const approved = await store.decide(request.approvalId, {
      decision: "approve",
      decidedBy: "alice",
      idempotencyKey: "k-approve",
      now: T0,
    });
    expect(approved.ok).toBe(true);
    if (!approved.ok) return;
    expect(approved.record.status).toBe("approved");

    const client = createFakeMailClient();
    const sink = recordingSink();
    const outcome = await adapter(approvals, client, now, sink).run(mail, {
      approvalId: request.approvalId,
      issuedAt: T0.toISOString(),
    });

    expect(outcome.ok).toBe(true);
    expect(outcome.code).toBeNull();
    expect(outcome.delivered).toBe(false); // fake client is simulated
    expect(outcome.receipted).toBe(true);
    expect(client.calls).toHaveLength(1);
    expect(client.calls[0]).toMatchObject({
      recipient: mail.recipient,
      approvalId: request.approvalId,
      intentDigest: request.intentDigest,
    });

    expect(sink.written.map((entry) => entry.stage)).toEqual(["decision", "outcome"]);
    for (const receipt of [outcome.receipt, outcome.outcomeReceipt]) {
      expect(receipt).toBeTruthy();
      expect(verifyReceipt(receipt, { publicKey }).ok).toBe(true);
    }
    expect(outcome.receipt?.payload).toMatchObject({
      recipient: mail.recipient,
      approval_kind: "mail_send",
      approval_status: "approved",
      approval_digest: request.actionDigest,
      intent_digest: request.intentDigest,
      verdict: "allow",
    });
    expect(outcome.outcomeReceipt?.payload).toMatchObject({ outcome: "sent" });
  });

  it("refuses a different recipient before the client is called", async () => {
    const now = () => T0;
    const store = makeStore(now);
    const approvals = createLocalApprovalAdapter(store, "mail");
    const mail = intent();
    const request = await requestMailApproval(mail, { approvals, now: T0 });
    await store.decide(request.approvalId, {
      decision: "approve",
      decidedBy: "alice",
      idempotencyKey: "k-approve",
      now: T0,
    });

    const client = createFakeMailClient();
    const tampered = { ...mail, recipient: "attacker@example.test" };
    const outcome = await adapter(approvals, client, now).run(tampered, {
      approvalId: request.approvalId,
    });
    expect(outcome).toMatchObject({ ok: false, code: "approval_mismatch", stage: "approval" });
    expect(client.calls).toHaveLength(0);
  });

  it("refuses a tampered body digest for the same recipient", async () => {
    const now = () => T0;
    const store = makeStore(now);
    const approvals = createLocalApprovalAdapter(store, "mail");
    const mail = intent();
    const request = await requestMailApproval(mail, { approvals, now: T0 });
    await store.decide(request.approvalId, {
      decision: "approve",
      decidedBy: "alice",
      idempotencyKey: "k-approve",
      now: T0,
    });

    const client = createFakeMailClient();
    const tampered = { ...mail, bodyDigest: computeMailBodyDigest("different body") };
    const outcome = await adapter(approvals, client, now).run(tampered, {
      approvalId: request.approvalId,
    });
    expect(outcome).toMatchObject({ ok: false, code: "approval_mismatch" });
    expect(client.calls).toHaveLength(0);
  });
});

describe("mail approval wiring — refusals stop before the client", () => {
  async function pendingRequest() {
    let now = T0;
    const clock = () => now;
    const store = makeStore(clock);
    const approvals = createLocalApprovalAdapter(store, "mail");
    const mail = intent();
    const request = await requestMailApproval(mail, {
      approvals,
      now: T0,
      policy: { ttlSeconds: 60 },
    });
    return {
      mail,
      request,
      store,
      approvals,
      clock,
      advance: (ms: number) => (now = new Date(now.getTime() + ms)),
    };
  }

  it("refuses a pending approval", async () => {
    const ctx = await pendingRequest();
    const client = createFakeMailClient();
    const outcome = await adapter(ctx.approvals, client, ctx.clock).run(ctx.mail, {
      approvalId: ctx.request.approvalId,
    });
    expect(outcome).toMatchObject({ ok: false, code: "approval_not_approved" });
    expect(client.calls).toHaveLength(0);
  });

  it("refuses a denied approval", async () => {
    const ctx = await pendingRequest();
    const denied = await ctx.store.decide(ctx.request.approvalId, {
      decision: "deny",
      decidedBy: "alice",
      idempotencyKey: "k-deny",
      now: T0,
    });
    expect(denied.ok).toBe(true);
    const client = createFakeMailClient();
    const outcome = await adapter(ctx.approvals, client, ctx.clock).run(ctx.mail, {
      approvalId: ctx.request.approvalId,
    });
    expect(outcome).toMatchObject({ ok: false, code: "approval_not_approved" });
    expect(client.calls).toHaveLength(0);
  });

  it("refuses an expired approval", async () => {
    const ctx = await pendingRequest();
    ctx.advance(120_000);
    const client = createFakeMailClient();
    const outcome = await adapter(ctx.approvals, client, ctx.clock).run(ctx.mail, {
      approvalId: ctx.request.approvalId,
    });
    expect(outcome).toMatchObject({ ok: false, code: "approval_expired" });
    expect(client.calls).toHaveLength(0);
  });

  it("refuses an approve while an explicit mail step-up has not been granted", async () => {
    const now = () => T0;
    const store = makeStore(now);
    const approvals = createLocalApprovalAdapter(store, "mail");
    const mail = intent();
    const request = await requestMailApproval(mail, {
      approvals,
      now: T0,
      policy: { requireStepUp: true },
    });
    expect(request.record.stepUp.required).toBe(true);

    const refused = await store.decide(request.approvalId, {
      decision: "approve",
      decidedBy: "alice",
      idempotencyKey: "k-missing",
      now: T0,
    });
    expect(refused).toMatchObject({ ok: false, code: "step_up_required" });
    expect((await store.get(request.approvalId))?.status).toBe("pending");

    const client = createFakeMailClient();
    const outcome = await adapter(approvals, client, now).run(mail, {
      approvalId: request.approvalId,
    });
    expect(outcome).toMatchObject({ ok: false, code: "approval_not_approved" });
    expect(client.calls).toHaveLength(0);
  });

  it("creates no request for an invalid recipient", async () => {
    const now = () => T0;
    const store = makeStore(now);
    const approvals = createLocalApprovalAdapter(store, "mail");

    await expect(
      requestMailApproval(intent({ recipient: "ops @example.test" }), { approvals, now: T0 }),
    ).rejects.toBeInstanceOf(AdapterApprovalRequestError);
    await expect(
      requestMailApproval(intent({ recipient: "" }), { approvals, now: T0 }),
    ).rejects.toMatchObject({ code: "invalid_intent" });

    expect(await store.list()).toHaveLength(0);
  });
});
