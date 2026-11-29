import { describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runDemoProof } from "../../../safety/demo-engine.js";
import { generateEd25519Keypair } from "../../../safety/lokahi-crypto.js";
import {
  appendTraceEntry,
  createTraceDocument,
  signTraceDocument,
  verifyTraceDocument,
} from "../../../safety/lokahi-trace.js";

describe("zero-key demo proof", () => {
  it("returns real ALLOW / REFUSE / ESCALATE verdicts and a verifiable trace", () => {
    const workspace = mkdtempSync(join(tmpdir(), "dirgha-demo-test-"));
    try {
      const result = runDemoProof({ workspace, now: new Date("2026-11-29T12:00:00.000Z") });
      const verdicts = Object.fromEntries(result.scenarios.map((s) => [s.id, s.verdict]));
      expect(verdicts["workspace-edit"]).toBe("ALLOW");
      expect(verdicts["destructive-shell"]).toBe("REFUSE");
      expect(verdicts["sensitive-push"]).toBe("ESCALATE");
      expect(verdicts["secret-read"]).toBe("REFUSE");
      expect(verdicts["confinement-edit"]).toBe("REFUSE");
      expect(result.escalation.approved).toBe(true);
      expect(result.escalation.replayRejected).toBe(true);
      expect(result.escalation.expiredRejected).toBe(true);
      expect(result.verification.valid).toBe(true);
      expect(result.tamper.edited.valid).toBe(false);
      expect(result.tamper.rehashed.signatureValid).toBe(false);
      expect(result.status).toBe("PASS");
    } finally {
      rmSync(workspace, { recursive: true, force: true });
    }
  });
});

describe("trace documents", () => {
  it("detects a deleted entry and a forged head signature", () => {
    const keys = generateEd25519Keypair();
    const document = createTraceDocument({ workspace: "unit-test", now: new Date(0) });
    appendTraceEntry(document, { kind: "note", subject: "one", verdict: "INFO", reason: "first", ts: new Date(0).toISOString() });
    appendTraceEntry(document, { kind: "policy_decision", subject: "two", verdict: "ALLOW", reason: "second", ts: new Date(0).toISOString() });
    const signed = signTraceDocument(document, keys.privateKeyPem);
    expect(verifyTraceDocument(signed, keys.publicKeyPem).valid).toBe(true);

    const truncated = { ...signed, entries: signed.entries.slice(0, 1) };
    const truncatedResult = verifyTraceDocument(truncated, keys.publicKeyPem);
    expect(truncatedResult.valid).toBe(false);
    expect(truncatedResult.reason).toBe("chain_head_mismatch");

    const otherKeys = generateEd25519Keypair();
    expect(verifyTraceDocument(signed, otherKeys.publicKeyPem).signatureValid).toBe(false);
  });
});
