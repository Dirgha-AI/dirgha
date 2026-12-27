import { describe, expect, it } from "vitest";
import {
  EVIDENCE_EXCERPT_CHARS,
  VERIFY_ATTEMPT_RECEIPT_KIND,
  VERIFY_ATTEMPT_SCHEMA,
  VERIFY_EVIDENCE_SCHEMA,
  boundedExcerpt,
  buildVerifyAttemptEvidence,
  buildVerifyEvidence,
  buildVerifyEvidenceReceiptPayload,
  emitVerifyEvidenceReceipt,
  sha256Digest,
  verifyVerifyEvidenceReceipt,
  type VerifyAttemptEvidence,
} from "../evidence.js";
import {
  CANONICAL_RECEIPT_KINDS,
  TrustStore,
  publicKeyRawBytes,
  receiptKindBindingError,
  signReceipt,
  summarizeReceiptKind,
  toPrivateKeyObject,
  toPublicKeyObject,
  type CanonicalReceipt,
} from "../../receipts/index.js";

const KEY_ID = "verify-test-2026";
const privateKey = toPrivateKeyObject(Buffer.alloc(32, 0x2b));
const publicKey = toPublicKeyObject(privateKey);
const signer = { keyId: KEY_ID, privateKey };

function trust(): TrustStore {
  const store = new TrustStore();
  store.addKey(KEY_ID, publicKeyRawBytes(publicKey));
  return store;
}

function attempt(
  overrides: Partial<Parameters<typeof buildVerifyAttemptEvidence>[0]> = {},
): VerifyAttemptEvidence {
  return buildVerifyAttemptEvidence({
    attempt: 1,
    sessionId: "session-1",
    agentStopReason: "stop",
    agentOk: true,
    acceptCommand: "node math.test.mjs",
    acceptExit: 0,
    ran: true,
    timedOut: false,
    durationMs: 42.4,
    stdout: "MATH TEST PASS\n",
    stderr: "",
    ...overrides,
  });
}

describe("boundedExcerpt", () => {
  it("keeps short text unchanged", () => {
    expect(boundedExcerpt("short output")).toBe("short output");
  });

  it("bounds long text to the limit while keeping head and tail", () => {
    const text = "H".repeat(2000) + "M".repeat(2000) + "T".repeat(200);
    const excerpt = boundedExcerpt(text);
    expect(excerpt.length).toBeLessThanOrEqual(EVIDENCE_EXCERPT_CHARS);
    expect(excerpt.startsWith("H")).toBe(true);
    expect(excerpt.endsWith("T".repeat(100))).toBe(true);
    expect(excerpt).toContain("chars omitted");
  });

  it("honours a custom bound and an empty bound", () => {
    expect(boundedExcerpt("x".repeat(100), 40).length).toBeLessThanOrEqual(40);
    expect(boundedExcerpt("anything", 0)).toBe("");
  });
});

describe("sha256Digest", () => {
  it("returns a prefixed deterministic sha256 hex digest", () => {
    const digest = sha256Digest("hello");
    expect(digest).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(sha256Digest("hello")).toBe(digest);
    expect(sha256Digest("hello!")).not.toBe(digest);
  });
});

describe("buildVerifyAttemptEvidence", () => {
  it("records a passing acceptance run with digests and excerpts", () => {
    const record = attempt();
    expect(record.schema).toBe(VERIFY_ATTEMPT_SCHEMA);
    expect(record.attempt).toBe(1);
    expect(record.sessionId).toBe("session-1");
    expect(record.agentStopReason).toBe("stop");
    expect(record.agentOk).toBe(true);
    expect(record.acceptCommand).toBe("node math.test.mjs");
    expect(record.acceptExit).toBe(0);
    expect(record.ran).toBe(true);
    expect(record.timedOut).toBe(false);
    expect(record.durationMs).toBe(42);
    expect(record.passed).toBe(true);
    expect(record.verdict).toBe("passed");
    expect(record.stdoutDigest).toBe(sha256Digest("MATH TEST PASS\n"));
    expect(record.stderrDigest).toBe(sha256Digest(""));
    expect(record.stdoutExcerpt).toBe("MATH TEST PASS\n");
  });

  it("records a failing acceptance run", () => {
    const record = attempt({ acceptExit: 1, stdout: "MATH TEST FAIL\n" });
    expect(record.passed).toBe(false);
    expect(record.verdict).toBe("failed");
    expect(record.acceptExit).toBe(1);
    expect(record.ran).toBe(true);
  });

  it("records a timed-out acceptance run as failed, never passed", () => {
    const record = attempt({ acceptExit: 124, timedOut: true, durationMs: 60_000 });
    expect(record.passed).toBe(false);
    expect(record.verdict).toBe("failed");
    expect(record.timedOut).toBe(true);
    expect(record.ran).toBe(true);
  });

  it("records a command that could not run with a null exit and error", () => {
    const record = attempt({
      acceptExit: 0,
      ran: false,
      error: "spawn /bin/sh ENOENT",
    });
    expect(record.ran).toBe(false);
    expect(record.acceptExit).toBeNull();
    expect(record.passed).toBe(false);
    expect(record.verdict).toBe("not_run");
    expect(record.error).toBe("spawn /bin/sh ENOENT");
  });
});

describe("buildVerifyEvidence", () => {
  it("is verified only when an acceptance attempt ran and exited 0", () => {
    const evidence = buildVerifyEvidence({
      goal: "fix math",
      acceptCommand: "node math.test.mjs",
      cwd: "/workspace",
      attempts: [attempt()],
    });
    expect(evidence.schema).toBe(VERIFY_EVIDENCE_SCHEMA);
    expect(evidence.outcome).toBe("passed");
    expect(evidence.verified).toBe(true);
    expect(evidence.verifiedBy).toEqual({ attempt: 1, exitCode: 0, durationMs: 42 });
    expect(evidence.reason).toBeUndefined();
  });

  it("tracks the passing attempt across retries", () => {
    const evidence = buildVerifyEvidence({
      goal: "fix math",
      acceptCommand: "node math.test.mjs",
      cwd: "/workspace",
      attempts: [
        attempt({ attempt: 1, acceptExit: 1, stdout: "MATH TEST FAIL\n" }),
        attempt({ attempt: 2, acceptExit: 0, stdout: "MATH TEST PASS\n" }),
      ],
    });
    expect(evidence.verified).toBe(true);
    expect(evidence.verifiedBy?.attempt).toBe(2);
    expect(evidence.attempts).toHaveLength(2);
  });

  it("never treats a clean agent stop without a passing command as verified", () => {
    const evidence = buildVerifyEvidence({
      goal: "fix math",
      acceptCommand: "node math.test.mjs",
      cwd: "/workspace",
      attempts: [attempt({ acceptExit: 1, agentOk: true })],
    });
    expect(evidence.verified).toBe(false);
    expect(evidence.outcome).toBe("failed");
    expect(evidence.reason).toBe("acceptance_command_failed");
    expect(evidence.verifiedBy).toBeUndefined();
  });

  it("never treats a command that could not run as verified", () => {
    const evidence = buildVerifyEvidence({
      goal: "fix math",
      acceptCommand: "node math.test.mjs",
      cwd: "/workspace",
      attempts: [attempt({ ran: false, acceptExit: null, error: "ENOENT" })],
    });
    expect(evidence.verified).toBe(false);
    expect(evidence.reason).toBe("acceptance_command_did_not_run");
  });

  it("never treats a timed-out command as verified", () => {
    const evidence = buildVerifyEvidence({
      goal: "fix math",
      acceptCommand: "node math.test.mjs",
      cwd: "/workspace",
      attempts: [attempt({ acceptExit: 124, timedOut: true })],
    });
    expect(evidence.verified).toBe(false);
    expect(evidence.reason).toBe("acceptance_command_timed_out");
  });

  it("reports no_attempts when nothing ran", () => {
    const evidence = buildVerifyEvidence({
      goal: "fix math",
      acceptCommand: "node math.test.mjs",
      cwd: "/workspace",
      attempts: [],
    });
    expect(evidence.verified).toBe(false);
    expect(evidence.outcome).toBe("failed");
    expect(evidence.reason).toBe("no_attempts");
  });
});

describe("verify.attempt receipt", () => {
  const evidence = buildVerifyEvidence({
    goal: "fix math",
    acceptCommand: "node math.test.mjs",
    cwd: "/workspace",
    attempts: [attempt()],
  });

  it("registers the kind and binds its payload marker", () => {
    expect(CANONICAL_RECEIPT_KINDS).toContain(VERIFY_ATTEMPT_RECEIPT_KIND);
    const payload = buildVerifyEvidenceReceiptPayload(evidence);
    expect(payload.source_schema).toBe(VERIFY_EVIDENCE_SCHEMA);
    expect(receiptKindBindingError(VERIFY_ATTEMPT_RECEIPT_KIND, payload)).toBeNull();
    expect(
      receiptKindBindingError(VERIFY_ATTEMPT_RECEIPT_KIND, { unrelated: true }),
    ).toBe("kind_payload_mismatch");
    const summary = summarizeReceiptKind(VERIFY_ATTEMPT_RECEIPT_KIND, payload);
    expect(summary).toMatchObject({
      kind: VERIFY_ATTEMPT_RECEIPT_KIND,
      summary: {
        goal: "fix math",
        accept_command: "node math.test.mjs",
        outcome: "passed",
        verified: true,
        attempt_count: 1,
      },
    });
  });

  it("signs evidence and verifies offline; tampering fails", () => {
    const receipt = emitVerifyEvidenceReceipt({
      evidence,
      signer,
      issuedAt: "2026-12-27T00:00:00Z",
      nonce: "00112233445566778899aabbccddeeff",
    });
    expect(receipt.kind).toBe(VERIFY_ATTEMPT_RECEIPT_KIND);
    expect(receipt.payload.verified).toBe(true);
    expect(receipt.payload.attempts).toHaveLength(1);

    const verified = verifyVerifyEvidenceReceipt(receipt, {
      keyResolver: trust().resolver(),
    });
    expect(verified).toMatchObject({
      ok: true,
      reason: "ok",
      kind: VERIFY_ATTEMPT_RECEIPT_KIND,
      trust: "ed25519-verified",
      state: "verified",
    });

    const tampered = JSON.parse(JSON.stringify(receipt)) as CanonicalReceipt;
    (tampered.payload as Record<string, unknown>).verified = false;
    expect(
      verifyVerifyEvidenceReceipt(tampered, { keyResolver: trust().resolver() }).ok,
    ).toBe(false);
  });

  it("rejects a receipt signed under another kind", () => {
    const other = signReceipt(buildVerifyEvidenceReceiptPayload(evidence), privateKey, {
      keyId: KEY_ID,
      kind: "audit",
    });
    const result = verifyVerifyEvidenceReceipt(other, {
      keyResolver: trust().resolver(),
    });
    expect(result).toMatchObject({ ok: false, reason: "unexpected_kind", state: "failed" });
  });
});
