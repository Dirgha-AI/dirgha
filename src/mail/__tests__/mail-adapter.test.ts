/**
 * Mail send boundary tests — offline, deterministic, fail-closed.
 *
 * No network, no credentials outside the test process, no live delivery.
 */

import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  applyCancellation,
  applyDecision,
  buildApprovalRecord,
  type ApprovalRecord,
} from "../../approvals/model.js";
import type { ApprovalQueueAdapter } from "../../approvals/adapters.js";
import { createGuard } from "../../safety/guard/index.js";
import {
  toPrivateKeyObject,
  toPublicKeyObject,
  verifyReceipt,
} from "../../receipts/index.js";
import {
  buildMailReceiptPayload,
  computeMailBodyDigest,
  computeMailIntentDigest,
  createMailAdapter,
  mailApprovalInput,
  type MailAdapter,
} from "../mail-adapter.js";
import { createFakeMailClient, createUnavailableMailClient } from "../mail-client.js";
import type { MailIntent } from "../types.js";

const T0 = new Date("2026-12-22T09:00:00.000Z");
const KEY_ID = "mail-test-2026";
const seed = Buffer.alloc(32, 0x6d);
const privateKey = toPrivateKeyObject(seed);
const publicKey = toPublicKeyObject(privateKey);

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "dirgha-mail-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function intent(overrides: Partial<MailIntent> = {}): MailIntent {
  return {
    workspaceId: "wsp_mail",
    requester: { id: "avatar-nova", kind: "avatar", label: "Nova" },
    recipient: "ops@example.test",
    subject: "Release notice",
    bodyDigest: computeMailBodyDigest("The 2.2.8 release is out."),
    attachments: [computeMailBodyDigest("changelog"), computeMailBodyDigest("sbom")],
    purpose: "Notify the operations list about the release",
    ...overrides,
  };
}

function makeGuard(effect: "allow" | "deny") {
  const dir = makeTempDir();
  return createGuard({
    cwd: dir,
    includeBuiltins: false,
    homeDir: dir,
    userFile: join(dir, "permissions.json"),
    projectFile: join(dir, "project-permissions.json"),
    rules: [
      {
        id: `mail.test.${effect}`,
        action: "network",
        resource: "*",
        effect,
        reason: `test ${effect} for mail send`,
      },
    ],
  });
}

function fakeApprovals(
  record: ApprovalRecord | null,
  options: { failGet?: boolean } = {},
): ApprovalQueueAdapter {
  return {
    surface: "mail",
    async list() {
      return record ? [record] : [];
    },
    async get(id: string) {
      if (options.failGet) throw new Error("queue unavailable");
      return record && record.id === id ? record : null;
    },
    async request() {
      throw new Error("not used in tests");
    },
    async decide() {
      throw new Error("not used in tests");
    },
    async cancel() {
      throw new Error("not used in tests");
    },
    async verify() {
      return { valid: true, entries: record ? 1 : 0 };
    },
  };
}

async function approvedRecord(
  mailIntent: MailIntent,
  now: Date = T0,
): Promise<ApprovalRecord> {
  const input = mailApprovalInput(mailIntent, {
    riskLevel: "medium",
    stepUp: false,
    ttlSeconds: 600,
  });
  const record = buildApprovalRecord(input, now);
  const result = await applyDecision(
    record,
    { decision: "approve", decidedBy: "user-1", reason: "ok" },
    { now: new Date(now.getTime() + 1_000) },
  );
  if (!result.ok) throw new Error(`approval fixture failed: ${result.code}`);
  return result.record;
}

function recordingSink(options: { failOnStage?: "decision" | "outcome" } = {}) {
  const written: Array<{ kind: string; stage: string; receipt: unknown }> = [];
  return {
    written,
    async write(receipt: { kind: string }, meta: { stage: string }) {
      if (options.failOnStage === meta.stage) throw new Error("receipt sink down");
      written.push({ kind: receipt.kind, stage: meta.stage, receipt });
    },
  };
}

function adapter(overrides: {
  guardEffect?: "allow" | "deny";
  client?: ReturnType<typeof createFakeMailClient>;
  approvals?: ApprovalQueueAdapter;
  receipts?: { write: (receipt: never, meta: never) => Promise<void> };
  now?: () => Date;
} = {}): MailAdapter {
  const client = overrides.client ?? createFakeMailClient();
  return createMailAdapter({
    guard: makeGuard(overrides.guardEffect ?? "allow"),
    approvals: overrides.approvals ?? fakeApprovals(null),
    client,
    signer: { keyId: KEY_ID, privateKey },
    ...(overrides.receipts ? { receipts: overrides.receipts as never } : {}),
    now: overrides.now ?? (() => T0),
  });
}

describe("mail send adapter — allow path", () => {
  it("gates, requires an approved mail_send approval, and receipts the run", async () => {
    const mail = intent();
    const approval = await approvedRecord(mail);
    const client = createFakeMailClient();
    const sink = recordingSink();
    const mailAdapter = adapter({ client, approvals: fakeApprovals(approval), receipts: sink });

    const outcome = await mailAdapter.run(mail, {
      approvalId: approval.id,
      issuedAt: T0.toISOString(),
    });

    expect(outcome.ok).toBe(true);
    expect(outcome.code).toBeNull();
    expect(outcome.delivered).toBe(false); // fake client is simulated
    expect(outcome.receipted).toBe(true);
    expect(outcome.decision?.effect).toBe("allow");
    expect(client.calls).toHaveLength(1);
    expect(client.calls[0]).toMatchObject({
      recipient: "ops@example.test",
      subject: "Release notice",
      bodyDigest: mail.bodyDigest,
      attachments: mail.attachments,
      purpose: mail.purpose,
      approvalId: approval.id,
      intentDigest: computeMailIntentDigest(mail),
    });
    expect(mailAdapter.live).toBe(false);

    expect(sink.written.map((entry) => entry.stage)).toEqual(["decision", "outcome"]);
    expect(outcome.receipt?.kind).toBe("mail.send.decision");
    expect(outcome.outcomeReceipt?.kind).toBe("mail.send.outcome");

    // Both receipts verify offline with the pinned public key.
    for (const receipt of [outcome.receipt, outcome.outcomeReceipt]) {
      expect(receipt).toBeTruthy();
      const verified = verifyReceipt(receipt, { publicKey });
      expect(verified.ok).toBe(true);
    }
    expect(outcome.receipt?.payload).toMatchObject({
      recipient: "ops@example.test",
      subject: "Release notice",
      body_digest: mail.bodyDigest,
      attachment_digests: mail.attachments,
      purpose: mail.purpose,
      approval_kind: "mail_send",
      approval_status: "approved",
      verdict: "allow",
    });
    // The body itself never enters the receipt; only its digest does.
    expect(outcome.receipt?.payload).not.toHaveProperty("body");
    expect(outcome.receipt?.payload).not.toHaveProperty("outcome");
    expect(outcome.outcomeReceipt?.payload).toMatchObject({ outcome: "sent" });
  });

  it("keeps the receipt payload deterministic (no timestamps or random ids)", async () => {
    const mail = intent();
    const approval = await approvedRecord(mail);
    const decision = makeGuard("allow").check(
      {
        tool: "mail_send",
        action: "network",
        target: mail.recipient,
        inputs: { recipient: mail.recipient },
      },
      { explain: "fails" },
    );
    const first = buildMailReceiptPayload({ intent: mail, decision, approval, module: "mail" });
    const second = buildMailReceiptPayload({ intent: mail, decision, approval, module: "mail" });
    expect(second).toEqual(first);
    expect(first.intent_digest).toBe(computeMailIntentDigest(mail));

    const timeish = new Set([
      "issued_at",
      "created_at",
      "createdAt",
      "decided_at",
      "decidedAt",
      "nonce",
      "approval_id",
      "approvalId",
      "message_id",
      "messageId",
    ]);
    for (const key of Object.keys(first)) expect(timeish.has(key)).toBe(false);

    // Two runs with the same intent and approval produce the same payload hash.
    const runAdapter = adapter({ approvals: fakeApprovals(approval) });
    const a = await runAdapter.run(mail, {
      approvalId: approval.id,
      issuedAt: T0.toISOString(),
    });
    const b = await runAdapter.run(mail, {
      approvalId: approval.id,
      issuedAt: T0.toISOString(),
    });
    expect(a.receipt?.payload_sha256).toBe(b.receipt?.payload_sha256);
    expect(a.receipt?.nonce).not.toBe(b.receipt?.nonce);
  });

  it("derives the body digest from the body and binds it into the intent digest", () => {
    const digest = computeMailBodyDigest("hello");
    expect(digest).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(computeMailBodyDigest("hello")).toBe(digest);
    expect(computeMailBodyDigest("hello!")).not.toBe(digest);

    const base = intent();
    expect(computeMailIntentDigest(base)).toBe(computeMailIntentDigest({ ...base }));
    expect(computeMailIntentDigest({ ...base, subject: "Other" })).not.toBe(
      computeMailIntentDigest(base),
    );
    expect(
      computeMailIntentDigest({ ...base, attachments: [...base.attachments].reverse() }),
    ).not.toBe(computeMailIntentDigest(base));
  });
});

describe("mail send adapter — refusals (fail closed)", () => {
  it("denies before any client call when Guard denies the send", async () => {
    const mail = intent();
    const approval = await approvedRecord(mail);
    const client = createFakeMailClient();
    const sink = recordingSink();
    const outcome = await adapter({
      guardEffect: "deny",
      client,
      approvals: fakeApprovals(approval),
      receipts: sink,
    }).run(mail, { approvalId: approval.id });

    expect(outcome.ok).toBe(false);
    expect(outcome.code).toBe("gate_denied");
    expect(outcome.decision?.effect).toBe("deny");
    expect(client.calls).toHaveLength(0);
    expect(sink.written).toHaveLength(0);
  });

  it("fails closed when the gate is unavailable", async () => {
    const mail = intent();
    const approval = await approvedRecord(mail);
    const client = createFakeMailClient();
    const brokenGuard = {
      ...makeGuard("allow"),
      check() {
        throw new Error("engine exploded");
      },
      failClosed() {
        throw new Error("engine exploded");
      },
    };
    const outcome = await createMailAdapter({
      guard: brokenGuard,
      approvals: fakeApprovals(approval),
      client,
      signer: { keyId: KEY_ID, privateKey },
      now: () => T0,
    }).run(mail, { approvalId: approval.id });

    expect(outcome.ok).toBe(false);
    expect(outcome.code).toBe("gate_unavailable");
    expect(client.calls).toHaveLength(0);
  });

  it("refuses when no approval id is supplied", async () => {
    const client = createFakeMailClient();
    const outcome = await adapter({ client }).run(intent());
    expect(outcome.ok).toBe(false);
    expect(outcome.code).toBe("approval_required");
    expect(client.calls).toHaveLength(0);
  });

  it("refuses an unknown approval id", async () => {
    const client = createFakeMailClient();
    const outcome = await adapter({ client, approvals: fakeApprovals(null) }).run(intent(), {
      approvalId: "apr_missing",
    });
    expect(outcome.ok).toBe(false);
    expect(outcome.code).toBe("approval_not_found");
    expect(client.calls).toHaveLength(0);
  });

  it("refuses a pending (unapproved) record", async () => {
    const mail = intent();
    const pending = buildApprovalRecord(
      mailApprovalInput(mail, { riskLevel: "medium", stepUp: false, ttlSeconds: 600 }),
      T0,
    );
    const client = createFakeMailClient();
    const outcome = await adapter({ client, approvals: fakeApprovals(pending) }).run(mail, {
      approvalId: pending.id,
    });
    expect(outcome.code).toBe("approval_not_approved");
    expect(client.calls).toHaveLength(0);
  });

  it("refuses denied and cancelled records", async () => {
    const mail = intent();
    const base = buildApprovalRecord(
      mailApprovalInput(mail, { riskLevel: "medium", stepUp: false, ttlSeconds: 600 }),
      T0,
    );
    const denied = await applyDecision(
      base,
      { decision: "deny", decidedBy: "user-1" },
      { now: new Date(T0.getTime() + 1_000) },
    );
    if (!denied.ok) throw new Error("deny fixture failed");
    const cancelled = applyCancellation(base, { cancelledBy: "user-1" }, T0);

    for (const record of [denied.record, cancelled.record]) {
      const client = createFakeMailClient();
      const outcome = await adapter({ client, approvals: fakeApprovals(record) }).run(mail, {
        approvalId: record.id,
      });
      expect(outcome.code).toBe("approval_not_approved");
      expect(client.calls).toHaveLength(0);
    }
  });

  it("refuses an expired approval", async () => {
    const mail = intent();
    const approval = await approvedRecord(mail);
    const client = createFakeMailClient();
    const outcome = await adapter({
      client,
      approvals: fakeApprovals(approval),
      now: () => new Date(T0.getTime() + 3_600_000),
    }).run(mail, { approvalId: approval.id });
    expect(outcome.code).toBe("approval_expired");
    expect(client.calls).toHaveLength(0);
  });

  it("refuses an approval for a different recipient", async () => {
    const mail = intent();
    const approval = await approvedRecord(intent({ recipient: "other@example.test" }));
    const client = createFakeMailClient();
    const outcome = await adapter({ client, approvals: fakeApprovals(approval) }).run(mail, {
      approvalId: approval.id,
    });
    expect(outcome.code).toBe("approval_mismatch");
    expect(client.calls).toHaveLength(0);
  });

  it("refuses an approval for a different body or attachment set", async () => {
    const mail = intent();
    for (const variant of [
      intent({ bodyDigest: computeMailBodyDigest("different body") }),
      intent({ attachments: [] }),
      intent({ subject: "Different subject" }),
    ]) {
      const approval = await approvedRecord(variant);
      const client = createFakeMailClient();
      const outcome = await adapter({ client, approvals: fakeApprovals(approval) }).run(mail, {
        approvalId: approval.id,
      });
      expect(outcome.code).toBe("approval_mismatch");
      expect(client.calls).toHaveLength(0);
    }
  });

  it("refuses an approval from a different workspace", async () => {
    const mail = intent();
    // Same message fields, different workspace: the input digest alone would not catch it.
    const approval = await approvedRecord(intent({ workspaceId: "wsp_other" }));
    const client = createFakeMailClient();
    const outcome = await adapter({ client, approvals: fakeApprovals(approval) }).run(mail, {
      approvalId: approval.id,
    });
    expect(outcome.code).toBe("approval_mismatch");
    expect(client.calls).toHaveLength(0);
  });

  it("refuses a non-mail_send approval kind", async () => {
    const mail = intent();
    const record = buildApprovalRecord(
      {
        workspaceId: mail.workspaceId,
        kind: "tool_action",
        requester: mail.requester,
        action: {
          tool: "mail",
          action: "send",
          target: mail.recipient,
          input: { recipient: mail.recipient },
        },
        resource: { summary: "wrong kind" },
      },
      T0,
    );
    const approved = await applyDecision(
      record,
      { decision: "approve", decidedBy: "user-1" },
      { now: new Date(T0.getTime() + 1_000) },
    );
    if (!approved.ok) throw new Error("approval fixture failed");
    const client = createFakeMailClient();
    const outcome = await adapter({
      client,
      approvals: fakeApprovals(approved.record),
    }).run(mail, { approvalId: approved.record.id });
    expect(outcome.code).toBe("approval_mismatch");
    expect(client.calls).toHaveLength(0);
  });

  it("fails closed when the decision receipt cannot be persisted", async () => {
    const mail = intent();
    const approval = await approvedRecord(mail);
    const client = createFakeMailClient();
    const sink = recordingSink({ failOnStage: "decision" });
    const outcome = await adapter({
      client,
      approvals: fakeApprovals(approval),
      receipts: sink,
    }).run(mail, { approvalId: approval.id });
    expect(outcome.ok).toBe(false);
    expect(outcome.code).toBe("receipt_unavailable");
    expect(client.calls).toHaveLength(0);
  });

  it("refuses malformed intents before the gate", async () => {
    const client = createFakeMailClient();
    for (const bad of [
      intent({ recipient: "" }),
      intent({ recipient: "not an address" }),
      intent({ subject: "" }),
      intent({ bodyDigest: "" }),
      intent({ attachments: [""] }),
      intent({ attachments: "nope" as never }),
      intent({ purpose: "" }),
      intent({ workspaceId: "" }),
    ]) {
      const outcome = await adapter({ client }).run(bad);
      expect(outcome.code).toBe("invalid_intent");
    }
    expect(client.calls).toHaveLength(0);
  });
});

describe("mail send adapter — client boundary", () => {
  it("reports a client transport failure as a refusal and receipts it", async () => {
    const mail = intent();
    const approval = await approvedRecord(mail);
    const sink = recordingSink();
    const client = createFakeMailClient({ throwOnSend: "socket closed" });
    const outcome = await adapter({ client, approvals: fakeApprovals(approval), receipts: sink }).run(
      mail,
      { approvalId: approval.id },
    );
    expect(outcome.ok).toBe(false);
    expect(outcome.code).toBe("mail_unavailable");
    expect(outcome.delivered).toBe(false);
    expect(outcome.receipted).toBe(true);
    expect(sink.written.map((entry) => entry.stage)).toEqual(["decision", "outcome"]);
    expect(outcome.outcomeReceipt?.payload).toMatchObject({ outcome: "mail_unavailable" });
  });

  it("reports a client refusal without claiming delivery", async () => {
    const mail = intent();
    const approval = await approvedRecord(mail);
    const client = createFakeMailClient({ refuse: { code: "recipient_unknown" } });
    const outcome = await adapter({ client, approvals: fakeApprovals(approval) }).run(mail, {
      approvalId: approval.id,
    });
    expect(outcome.ok).toBe(false);
    expect(outcome.code).toBe("mail_refused");
    expect(outcome.delivered).toBe(false);
    expect(outcome.delivery?.code).toBe("recipient_unknown");
  });

  it("fails closed when the outcome receipt cannot be persisted after delivery", async () => {
    const mail = intent();
    const approval = await approvedRecord(mail);
    const sink = recordingSink({ failOnStage: "outcome" });
    const client = createFakeMailClient();
    const outcome = await adapter({ client, approvals: fakeApprovals(approval), receipts: sink }).run(
      mail,
      { approvalId: approval.id },
    );
    expect(outcome.ok).toBe(false);
    expect(outcome.code).toBe("outcome_receipt_unavailable");
    expect(outcome.delivery?.ok).toBe(true);
  });

  it("fails closed with the unavailable client", async () => {
    const mail = intent();
    const approval = await approvedRecord(mail);
    const outcome = await createMailAdapter({
      guard: makeGuard("allow"),
      approvals: fakeApprovals(approval),
      client: createUnavailableMailClient(),
      signer: { keyId: KEY_ID, privateKey },
      now: () => T0,
    }).run(mail, { approvalId: approval.id });
    expect(outcome.code).toBe("mail_unavailable");
    expect(outcome.delivered).toBe(false);
  });
});
