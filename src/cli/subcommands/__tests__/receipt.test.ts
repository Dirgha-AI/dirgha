/**
 * Offline tests for `dirgha receipt verify`.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { readFileSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { receiptStdin, receiptSubcommand } from "../receipt.js";
import {
  TrustStore,
  auditEntryHash,
  canonicalizeJcs,
  createReceiptChain,
  createSignedCheckpoint,
  publicKeyRawBytes,
  signReceipt,
  toPrivateKeyObject,
  toPublicKeyObject,
  type CanonicalReceipt,
} from "../../../receipts/index.js";
import {
  buildGuardDecisionReceiptPayload,
  emitGuardDecisionReceipt,
} from "../../../safety/guard/decision-receipt.js";
import { createGuardDecisionLogHead } from "../../../safety/guard/decision-log.js";
import { buildSpendReceiptPayload } from "../../../pay/spend-adapter.js";
import { SPEND_DECISION_RECEIPT_KIND } from "../../../pay/types.js";
import { buildMailReceiptPayload, computeMailBodyDigest } from "../../../mail/mail-adapter.js";
import {
  MAIL_DECISION_RECEIPT_KIND,
  MAIL_OUTCOME_RECEIPT_KIND,
  type MailIntent,
} from "../../../mail/types.js";
import {
  createDecisionReceipt,
  createEvidenceBundle,
  signReceipt as signDecisionReceipt,
} from "../../../evidence/decision-receipt.js";
import {
  appendTraceEntry,
  createTraceDocument,
  signTraceDocument,
  type TraceDocument,
} from "../../../safety/lokahi-trace.js";

const KEY_SEED = Buffer.alloc(32, 0x11);
const privateKey = toPrivateKeyObject(KEY_SEED);
const publicKey = toPublicKeyObject(privateKey);
const issuedAt = "2026-12-19T00:00:00Z";

let directory: string;
let stdout: ReturnType<typeof vi.spyOn>;
let stderr: ReturnType<typeof vi.spyOn>;

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "dirgha-receipt-cli-"));
  stdout = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
  stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
});

afterEach(async () => {
  vi.restoreAllMocks();
  await rm(directory, { recursive: true, force: true });
});

function stdoutText(): string {
  return stdout.mock.calls.map(([chunk]) => String(chunk)).join("");
}

function stderrText(): string {
  return stderr.mock.calls.map(([chunk]) => String(chunk)).join("");
}

function receipt(index = 0): CanonicalReceipt {
  return signReceipt(
    { action_id: `act-${index}`, decision: "ALLOW" },
    privateKey,
    {
      keyId: "canonical-2026-01",
      kind: "decision",
      nonce: `nonce-${String(index).padStart(12, "0")}`,
      issuedAt,
    },
  );
}

async function writeTrustStore(): Promise<string> {
  const store = new TrustStore();
  store.addKey("canonical-2026-01", publicKeyRawBytes(publicKey));
  const path = join(directory, "trust-store.json");
  await writeFile(path, JSON.stringify(store.toDict()), "utf8");
  return path;
}

describe("dirgha receipt command", () => {
  it("registers the receipt verb and shows inert help", async () => {
    expect(receiptSubcommand.name).toBe("receipt");
    expect(await receiptSubcommand.run(["--help"], { cwd: directory })).toBe(0);
    expect(stdoutText()).toContain("Usage: dirgha receipt");
  });

  it("rejects usage errors without touching files", async () => {
    expect(await receiptSubcommand.run(["verify"], { cwd: directory })).toBe(2);
    expect(await receiptSubcommand.run(["unknown"], { cwd: directory })).toBe(2);
    expect(
      await receiptSubcommand.run(["verify", "--in", "x", "--bogus"], { cwd: directory }),
    ).toBe(2);
    expect(stderrText().length).toBeGreaterThan(0);
  });

  it("verifies a canonical receipt JSON with JSON output", async () => {
    const path = join(directory, "receipt.json");
    await writeFile(path, JSON.stringify(receipt()), "utf8");
    const trust = await writeTrustStore();

    expect(
      await receiptSubcommand.run(["verify", "--in", path, "--trust-store", trust], {
        cwd: directory,
      }),
    ).toBe(0);
    const output = JSON.parse(stdoutText()) as {
      ok: boolean;
      state: string;
      format: string;
      reason: string;
      key_id: string;
    };
    expect(output).toMatchObject({
      ok: true,
      state: "verified",
      format: "canonical",
      reason: "ok",
      key_id: "canonical-2026-01",
    });

    const tampered = { ...receipt(), payload: { action_id: "act-0", decision: "DENY" } };
    await writeFile(path, JSON.stringify(tampered), "utf8");
    stdout.mockClear();
    expect(
      await receiptSubcommand.run(["verify", "--in", path, "--trust-store", trust], {
        cwd: directory,
      }),
    ).toBe(1);
    expect(JSON.parse(stdoutText())).toMatchObject({
      ok: false,
      state: "failed",
      reason: "payload_hash_mismatch",
    });
  });

  it("F-3: reports receipt age and whether a replay window was applied", async () => {
    const path = join(directory, "receipt-age.json");
    await writeFile(path, JSON.stringify(receipt()), "utf8");
    const trust = await writeTrustStore();

    expect(
      await receiptSubcommand.run(
        ["verify", "--in", path, "--trust-store", trust, "--now", "2026-12-19T00:00:10Z"],
        { cwd: directory },
      ),
    ).toBe(0);
    expect(JSON.parse(stdoutText())).toMatchObject({
      ok: true,
      state: "verified",
      receipt_age_seconds: 10,
      replay_window_applied: false,
      freshness_unchecked: true,
    });
    expect(JSON.parse(stdoutText())).not.toHaveProperty("max_age_seconds");

    stdout.mockClear();
    expect(
      await receiptSubcommand.run(
        [
          "verify",
          "--in",
          path,
          "--trust-store",
          trust,
          "--now",
          "2026-12-19T00:00:10Z",
          "--max-age",
          "3600",
        ],
        { cwd: directory },
      ),
    ).toBe(0);
    expect(JSON.parse(stdoutText())).toMatchObject({
      receipt_age_seconds: 10,
      replay_window_applied: true,
      max_age_seconds: 3600,
    });
    expect(JSON.parse(stdoutText())).not.toHaveProperty("freshness_unchecked");

    stdout.mockClear();
    expect(
      await receiptSubcommand.run(
        [
          "verify",
          "--in",
          path,
          "--trust-store",
          trust,
          "--now",
          "2026-12-19T01:06:40Z",
          "--max-age",
          "3600",
        ],
        { cwd: directory },
      ),
    ).toBe(1);
    expect(JSON.parse(stdoutText())).toMatchObject({
      ok: false,
      reason: "receipt_expired",
      receipt_age_seconds: 4000,
      replay_window_applied: true,
      max_age_seconds: 3600,
    });
  });

  it("verifies a hash-chained ledger JSONL with a signed checkpoint and detects truncation", async () => {
    const entries = createReceiptChain([receipt(0), receipt(1), receipt(2)]);
    const checkpoint = createSignedCheckpoint(entries, privateKey, {
      keyId: "canonical-2026-01",
      epoch: 1,
      issuedAt,
    });
    const ledgerPath = join(directory, "ledger.jsonl");
    const checkpointPath = join(directory, "checkpoint.json");
    const trust = await writeTrustStore();
    await writeFile(
      ledgerPath,
      `${entries.map((entry) => canonicalizeJcs(entry)).join("\n")}\n`,
      "utf8",
    );
    await writeFile(checkpointPath, JSON.stringify(checkpoint), "utf8");

    expect(
      await receiptSubcommand.run(
        [
          "verify",
          "--in",
          ledgerPath,
          "--checkpoint",
          checkpointPath,
          "--trust-store",
          trust,
          "--json",
        ],
        { cwd: directory },
      ),
    ).toBe(0);
    const output = JSON.parse(stdoutText()) as {
      ok: boolean;
      state: string;
      verified: number;
      truncated: boolean;
    };
    expect(output).toMatchObject({
      ok: true,
      state: "verified",
      verified: 3,
      truncated: false,
    });

    await writeFile(
      ledgerPath,
      `${entries.slice(0, 2).map((entry) => canonicalizeJcs(entry)).join("\n")}\n`,
      "utf8",
    );
    stdout.mockClear();
    expect(
      await receiptSubcommand.run(
        ["verify", "--in", ledgerPath, "--checkpoint", checkpointPath, "--trust-store", trust],
        { cwd: directory },
      ),
    ).toBe(1);
    const truncated = JSON.parse(stdoutText()) as {
      ok: boolean;
      truncated: boolean;
      errors: string[];
    };
    expect(truncated.ok).toBe(false);
    expect(truncated.truncated).toBe(true);
    expect(truncated.errors.join(" ")).toContain("truncated: checkpoint covers 3 entries");
  });

  it("F-2: exits 3 with truncation_unchecked for an unpinned ledger prefix", async () => {
    const entries = createReceiptChain([receipt(0), receipt(1), receipt(2)]);
    const ledgerPath = join(directory, "unpinned-ledger.jsonl");
    const trust = await writeTrustStore();
    await writeFile(
      ledgerPath,
      `${entries.slice(0, 2).map((entry) => canonicalizeJcs(entry)).join("\n")}\n`,
      "utf8",
    );

    expect(
      await receiptSubcommand.run(["verify", "--in", ledgerPath, "--trust-store", trust], {
        cwd: directory,
      }),
    ).toBe(3);
    expect(JSON.parse(stdoutText())).toMatchObject({
      ok: true,
      state: "verified",
      truncation_unchecked: true,
    });
  });

  it("reports legacy audit chains as honest legacy-unchecked", async () => {
    const base: Record<string, unknown> = {
      id: "audit-1",
      ts: "2026-12-19T00:00:00.000Z",
      kind: "policy_decision",
      payload: { actionId: "act-1" },
      prevHash: "GENESIS",
    };
    const entry = { ...base, hash: auditEntryHash(base) };
    const path = join(directory, "audit.ndjson");
    await writeFile(path, `${JSON.stringify(entry)}\n`, "utf8");

    expect(
      await receiptSubcommand.run(["verify", "--in", path, "--format", "jsonl"], {
        cwd: directory,
      }),
    ).toBe(1);
    expect(JSON.parse(stdoutText())).toMatchObject({
      ok: false,
      state: "legacy-unchecked",
      legacy_unchecked: true,
      reason: "unsigned_audit_chain",
      integrity_ok: true,
    });
  });

  it("verifies legacy evidence bundles with a pinned PEM key", async () => {
    const decision = signDecisionReceipt(
      createDecisionReceipt({
        receiptId: "dr_cli_1",
        actionId: "act-cli-1",
        actionDigest: `sha256:${"a".repeat(64)}`,
        decision: "ALLOW",
        reasonCode: "policy_allow",
        policy: { pack: "test/1" },
        issuedAt: "2026-12-19T00:00:00.000Z",
      }),
      privateKey,
      "canonical-2026-01",
    );
    const bundle = createEvidenceBundle([decision]);
    const bundlePath = join(directory, "bundle.json");
    const keyPath = join(directory, "public.pem");
    await writeFile(bundlePath, JSON.stringify(bundle), "utf8");
    await writeFile(
      keyPath,
      publicKey.export({ type: "spki", format: "pem" }).toString(),
      "utf8",
    );

    expect(
      await receiptSubcommand.run(["verify", "--in", bundlePath, "--key", keyPath], {
        cwd: directory,
      }),
    ).toBe(0);
    expect(JSON.parse(stdoutText())).toMatchObject({
      ok: true,
      state: "verified",
      format: "legacy-evidence-bundle",
      verified: 1,
    });
  });

  it("F-1: rejects duplicate receipts in a list and replayed entries beyond a checkpoint", async () => {
    const trust = await writeTrustStore();
    const duplicate = receipt();
    const listPath = join(directory, "duplicate-list.json");
    await writeFile(listPath, JSON.stringify([duplicate, duplicate]), "utf8");

    expect(
      await receiptSubcommand.run(["verify", "--in", listPath, "--trust-store", trust], {
        cwd: directory,
      }),
    ).toBe(1);
    expect(JSON.parse(stdoutText())).toMatchObject({
      ok: false,
      state: "failed",
      reason: "replay_detected",
    });

    const entries = createReceiptChain([receipt(0), receipt(1)]);
    const checkpoint = createSignedCheckpoint(entries, privateKey, {
      keyId: "canonical-2026-01",
      epoch: 1,
      issuedAt,
    });
    const replayed = createReceiptChain([receipt(0), receipt(1), receipt(0)]);
    const ledgerPath = join(directory, "replayed-ledger.jsonl");
    const checkpointPath = join(directory, "replayed-checkpoint.json");
    await writeFile(
      ledgerPath,
      `${replayed.map((entry) => canonicalizeJcs(entry)).join("\n")}\n`,
      "utf8",
    );
    await writeFile(checkpointPath, JSON.stringify(checkpoint), "utf8");

    stdout.mockClear();
    expect(
      await receiptSubcommand.run(
        [
          "verify",
          "--in",
          ledgerPath,
          "--checkpoint",
          checkpointPath,
          "--trust-store",
          trust,
        ],
        { cwd: directory },
      ),
    ).toBe(1);
    const output = JSON.parse(stdoutText()) as { ok: boolean; errors: string[] };
    expect(output.ok).toBe(false);
    expect(output.errors.join(" ")).toContain("duplicate_receipt");
    expect(output.errors.join(" ")).toContain("total_exceeds_tree_size");
  });

  it("verifies the committed canonical vector through the CLI", async () => {
    const vectorsPath = resolve(process.cwd(), "src/receipts/vectors/receipts-v1.json");
    const vectors = JSON.parse(readFileSync(vectorsPath, "utf8")) as {
      trust_store: unknown;
      receipts: { canonical_ok: CanonicalReceipt };
    };
    const receiptPath = join(directory, "vector.json");
    const trustPath = join(directory, "trust.json");
    await writeFile(receiptPath, JSON.stringify(vectors.receipts.canonical_ok), "utf8");
    await writeFile(trustPath, JSON.stringify(vectors.trust_store), "utf8");
    expect(
      await receiptSubcommand.run(["verify", "--in", receiptPath, "--trust-store", trustPath], {
        cwd: directory,
      }),
    ).toBe(0);
    expect(JSON.parse(stdoutText())).toMatchObject({ ok: true, state: "verified" });
  });
});

const guardDecisionFixture = {
  effect: "allow",
  requiresApproval: false,
  ruleIds: ["rule-a"],
  policyVersion: "policy-2026-01",
  trace: {
    decisiveRuleId: "rule-a",
    inputsDigest: `sha256:${"a".repeat(64)}`,
    traceHash: `sha256:${"b".repeat(64)}`,
    traceId: "trace-1",
    inputs: { tool: "pay", action: "spend", target: "acct-1" },
  },
} as unknown as Parameters<typeof buildGuardDecisionReceiptPayload>[0];

function guardReceipt() {
  return emitGuardDecisionReceipt({
    decision: guardDecisionFixture,
    module: "dirgha-cli",
    signer: { keyId: "canonical-2026-01", privateKey },
    issuedAt,
    nonce: "nonce-guard-000001",
  });
}

describe("dirgha receipt verify: all canonical kinds", () => {
  it("verifies guard.decision and pay.spend.decision with kind summaries", async () => {
    const trust = await writeTrustStore();
    const guardPath = join(directory, "guard.json");
    await writeFile(guardPath, JSON.stringify(guardReceipt()), "utf8");
    expect(
      await receiptSubcommand.run(["verify", "--in", guardPath, "--trust-store", trust], {
        cwd: directory,
      }),
    ).toBe(0);
    expect(JSON.parse(stdoutText())).toMatchObject({
      ok: true,
      state: "verified",
      kind: "guard.decision",
      kind_known: true,
      kind_summary: { kind: "guard.decision", summary: { verdict: "allow" } },
    });

    const payload = buildSpendReceiptPayload({
      intent: {
        workspaceId: "ws-1",
        requester: { id: "u1" },
        amount: 2500,
        currency: "usd_cents",
        counterparty: "acct-1",
        reason: "test",
        walletRef: "wallet-1",
      },
      decision: guardDecisionFixture,
      approval: null,
      module: "pay",
    } as unknown as Parameters<typeof buildSpendReceiptPayload>[0]);
    const payReceipt = signReceipt(payload, privateKey, {
      keyId: "canonical-2026-01",
      kind: SPEND_DECISION_RECEIPT_KIND,
      nonce: "nonce-pay-00000001",
      issuedAt,
    });
    const payPath = join(directory, "pay.json");
    await writeFile(payPath, JSON.stringify(payReceipt), "utf8");
    stdout.mockClear();
    expect(
      await receiptSubcommand.run(["verify", "--in", payPath, "--trust-store", trust], {
        cwd: directory,
      }),
    ).toBe(0);
    expect(JSON.parse(stdoutText())).toMatchObject({
      ok: true,
      kind: "pay.spend.decision",
      kind_summary: { title: "Pay spend decision (pre-settlement)" },
    });

    const wrongKind = signReceipt(
      buildGuardDecisionReceiptPayload(guardDecisionFixture, "dirgha-cli"),
      privateKey,
      {
        keyId: "canonical-2026-01",
        kind: SPEND_DECISION_RECEIPT_KIND,
        nonce: "nonce-wrong-000001",
        issuedAt,
      },
    );
    await writeFile(payPath, JSON.stringify(wrongKind), "utf8");
    stdout.mockClear();
    expect(
      await receiptSubcommand.run(["verify", "--in", payPath, "--trust-store", trust], {
        cwd: directory,
      }),
    ).toBe(1);
    expect(JSON.parse(stdoutText())).toMatchObject({
      ok: false,
      state: "failed",
      reason: "kind_payload_mismatch",
      kind: SPEND_DECISION_RECEIPT_KIND,
    });
  });

  it("verifies fresh mail.send.decision and mail.send.outcome receipts offline", async () => {
    const trust = await writeTrustStore();
    const mailIntent: MailIntent = {
      workspaceId: "ws-mail-1",
      requester: { id: "u1", kind: "human", label: "User One" },
      recipient: "ops@example.test",
      subject: "Release notice",
      bodyDigest: computeMailBodyDigest("The 2.2.8 release is out."),
      attachments: [computeMailBodyDigest("changelog")],
      purpose: "Notify the operations list about the release",
    };
    const approval = {
      id: "approval-mail-1",
      kind: "mail_send",
      status: "approved",
      action: { inputDigest: `sha256:${"e".repeat(64)}` },
    } as unknown as Parameters<typeof buildMailReceiptPayload>[0]["approval"];

    const decision = signReceipt(
      buildMailReceiptPayload({
        intent: mailIntent,
        decision: guardDecisionFixture,
        approval,
        module: "mail",
      }),
      privateKey,
      {
        keyId: "canonical-2026-01",
        kind: MAIL_DECISION_RECEIPT_KIND,
        nonce: "nonce-mail-dec-0001",
        issuedAt,
      },
    );
    const decisionPath = join(directory, "mail-decision.json");
    await writeFile(decisionPath, JSON.stringify(decision), "utf8");
    expect(
      await receiptSubcommand.run(["verify", "--in", decisionPath, "--trust-store", trust], {
        cwd: directory,
      }),
    ).toBe(0);
    expect(JSON.parse(stdoutText())).toMatchObject({
      ok: true,
      state: "verified",
      kind: MAIL_DECISION_RECEIPT_KIND,
      kind_known: true,
      kind_summary: {
        kind: MAIL_DECISION_RECEIPT_KIND,
        title: "Mail send decision (pre-delivery)",
        summary: { verdict: "allow", recipient: "ops@example.test", attachment_count: 1 },
      },
    });

    const outcome = signReceipt(
      buildMailReceiptPayload({
        intent: mailIntent,
        decision: guardDecisionFixture,
        approval,
        module: "mail",
        outcome: "sent",
      }),
      privateKey,
      {
        keyId: "canonical-2026-01",
        kind: MAIL_OUTCOME_RECEIPT_KIND,
        nonce: "nonce-mail-out-0001",
        issuedAt,
      },
    );
    const outcomePath = join(directory, "mail-outcome.json");
    await writeFile(outcomePath, JSON.stringify(outcome), "utf8");
    stdout.mockClear();
    expect(
      await receiptSubcommand.run(["verify", "--in", outcomePath, "--trust-store", trust], {
        cwd: directory,
      }),
    ).toBe(0);
    expect(JSON.parse(stdoutText())).toMatchObject({
      ok: true,
      kind: MAIL_OUTCOME_RECEIPT_KIND,
      kind_summary: {
        title: "Mail send outcome (post-delivery)",
        summary: { outcome: "sent" },
      },
    });

    // A decision payload signed under the outcome kind (and vice versa) fails closed.
    const mislabelled = signReceipt(
      buildMailReceiptPayload({
        intent: mailIntent,
        decision: guardDecisionFixture,
        approval,
        module: "mail",
      }),
      privateKey,
      {
        keyId: "canonical-2026-01",
        kind: MAIL_OUTCOME_RECEIPT_KIND,
        nonce: "nonce-mail-wrong-01",
        issuedAt,
      },
    );
    await writeFile(outcomePath, JSON.stringify(mislabelled), "utf8");
    stdout.mockClear();
    expect(
      await receiptSubcommand.run(["verify", "--in", outcomePath, "--trust-store", trust], {
        cwd: directory,
      }),
    ).toBe(1);
    expect(JSON.parse(stdoutText())).toMatchObject({
      ok: false,
      state: "failed",
      reason: "kind_payload_mismatch",
      kind: MAIL_OUTCOME_RECEIPT_KIND,
    });
  });

  it("verifies a Guard decision-log head pin offline", async () => {
    const trust = await writeTrustStore();
    const head = createGuardDecisionLogHead([], privateKey, {
      keyId: "canonical-2026-01",
      issuedAt,
    });
    const headPath = join(directory, "head.json");
    await writeFile(headPath, JSON.stringify(head), "utf8");
    expect(
      await receiptSubcommand.run(["verify", "--in", headPath, "--trust-store", trust], {
        cwd: directory,
      }),
    ).toBe(0);
    expect(JSON.parse(stdoutText())).toMatchObject({
      ok: true,
      format: "guard-head-pin",
      kind: "guard.decision-log.head",
      kind_summary: { summary: { count: 0, head: "GENESIS" } },
    });

    await writeFile(headPath, JSON.stringify({ ...head, count: 4 }), "utf8");
    stdout.mockClear();
    expect(
      await receiptSubcommand.run(["verify", "--in", headPath, "--trust-store", trust], {
        cwd: directory,
      }),
    ).toBe(1);
    expect(JSON.parse(stdoutText())).toMatchObject({
      ok: false,
      state: "failed",
      reason: "signature_invalid",
    });
  });

  it("reads a receipt from stdin with --in -", async () => {
    const trust = await writeTrustStore();
    const read = vi.spyOn(receiptStdin, "read").mockReturnValue(JSON.stringify(guardReceipt()));
    expect(
      await receiptSubcommand.run(["verify", "--in", "-", "--trust-store", trust], {
        cwd: directory,
      }),
    ).toBe(0);
    expect(read).toHaveBeenCalled();
    expect(JSON.parse(stdoutText())).toMatchObject({ ok: true, kind: "guard.decision" });
  });

  it("fails closed on malformed JSON", async () => {
    const path = join(directory, "broken.json");
    await writeFile(path, "{not json", "utf8");
    expect(await receiptSubcommand.run(["verify", "--in", path], { cwd: directory })).toBe(1);
    expect(JSON.parse(stdoutText())).toMatchObject({
      ok: false,
      state: "failed",
      reason: "malformed_input",
    });
  });
});

describe("dirgha receipt verify: dirgha.lokahi-trace.v1 traces", () => {
  async function writeTrace(): Promise<{ trace: TraceDocument; tracePath: string; pubPath: string }> {
    const privateKeyPem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
    const publicKeyPem = publicKey.export({ type: "spki", format: "pem" }).toString();
    const document = createTraceDocument({
      workspace: "demo",
      traceId: "trace-1",
      now: new Date("2026-12-19T00:00:00Z"),
    });
    appendTraceEntry(document, {
      kind: "policy_decision",
      subject: "fs_read: src/index.ts",
      verdict: "ALLOW",
      reason: "demonstration",
      ts: "2026-12-19T00:00:00Z",
    });
    const trace = signTraceDocument(document, privateKeyPem);
    const tracePath = join(directory, "receipt.json");
    const pubPath = join(directory, "receipt.pub.pem");
    await writeFile(tracePath, JSON.stringify(trace, null, 2), "utf8");
    await writeFile(pubPath, publicKeyPem, "utf8");
    return { trace, tracePath, pubPath };
  }

  it("verifies a signed trace offline with the pinned key", async () => {
    const { tracePath, pubPath } = await writeTrace();
    expect(
      await receiptSubcommand.run(["verify", "--in", tracePath, "--key", pubPath], {
        cwd: directory,
      }),
    ).toBe(0);
    expect(JSON.parse(stdoutText())).toMatchObject({
      ok: true,
      format: "lokahi-trace",
      trust: "ed25519-verified",
      state: "verified",
    });
  });

  it("fails closed with public_key_required when no key is supplied", async () => {
    const { tracePath } = await writeTrace();
    expect(await receiptSubcommand.run(["verify", "--in", tracePath], { cwd: directory })).toBe(1);
    expect(JSON.parse(stdoutText())).toMatchObject({
      ok: false,
      format: "lokahi-trace",
      state: "failed",
      reason: "public_key_required",
    });
  });

  it("rejects an edited trace with the chain break reason", async () => {
    const { trace, tracePath, pubPath } = await writeTrace();
    const tampered = {
      ...trace,
      entries: trace.entries.map((entry, index) =>
        index === 0 ? { ...entry, verdict: "REFUSE" } : entry,
      ),
    };
    await writeFile(tracePath, JSON.stringify(tampered), "utf8");
    expect(
      await receiptSubcommand.run(["verify", "--in", tracePath, "--key", pubPath], {
        cwd: directory,
      }),
    ).toBe(1);
    expect(JSON.parse(stdoutText())).toMatchObject({
      ok: false,
      state: "failed",
      reason: "chain_broken_at_entry_1",
    });
  });
});
