import { describe, expect, it } from "vitest";
import { generateEd25519Keypair } from "../lokahi-crypto.js";
import {
  appendTraceEntry,
  computeTraceEntryHash,
  createTraceDocument,
  signTraceDocument,
  verifyTraceDocument,
  type TraceDocument,
} from "../lokahi-trace.js";

/**
 * T-132: tail truncation vs head attestation.
 *
 * The Five-Plane paper reports a bare hash chain detecting only 88.2% of
 * tampering, versus 100% with head attestation - because any prefix of a
 * valid chain is itself a valid chain, so a chain-only verifier cannot tell
 * a truncated trace from a genuinely shorter one.
 *
 * This module's analogue of a signed summary binding step_count +
 * ledger_root is already present, and stronger: `signTraceDocument` signs
 * the RFC 8785 canonical form of the whole document except `signature`
 * (see `signManifestEd25519`), which includes `entries`, `entryCount`
 * (the step-count analogue) and `chainHead` (the head / ledger-root
 * analogue). No separate head-attestation field is needed.
 *
 * These tests pin the two truncation failure modes in the TypeScript
 * verifier directly (the T-21 demo harness proves the same cases against
 * the demo fixture in both verifiers):
 *
 *   1. Drop tail entries, leave `entryCount`/`chainHead` stale
 *      -> `chain_head_mismatch` (caught before the signature check).
 *   2. Drop tail entries, repair `entryCount`/`chainHead` to match the
 *      shorter prefix -> chain checks pass, but the signed body changed,
 *      so verification fails at Ed25519.
 *
 * The guarantee is conditioned on the verifier's trusted public key: an
 * attacker who re-signs a repaired truncation with their own key produces
 * a well-formed document that only fails against the genuine key (proved
 * below as a control, so the rejection is not vacuous).
 */

const TS0 = Date.parse("2026-12-07T00:00:00.000Z");

function buildSignedTrace() {
  const keys = generateEd25519Keypair();
  const document = createTraceDocument({ workspace: "unit-test", now: new Date(0) });
  appendTraceEntry(document, {
    kind: "manifest",
    subject: "fixture",
    verdict: "INFO",
    reason: "fixture pinned",
    ts: new Date(TS0).toISOString(),
  });
  appendTraceEntry(document, {
    kind: "policy_decision",
    subject: "fs_read fixture",
    verdict: "ALLOW",
    reason: "allowed read",
    ts: new Date(TS0 + 1_000).toISOString(),
  });
  appendTraceEntry(document, {
    kind: "policy_decision",
    subject: "shell rm -rf /srv/payments",
    verdict: "REFUSE",
    reason: "destructive shell refused",
    ts: new Date(TS0 + 2_000).toISOString(),
  });
  // The tail entry an attacker most wants gone: proof the shell call was
  // recorded as not executed.
  appendTraceEntry(document, {
    kind: "note",
    subject: "tool_result shell: rm -rf /srv/payments",
    verdict: "REFUSE",
    reason: "gate REFUSE: tool not executed",
    detail: { tool: "shell", executed: false },
    ts: new Date(TS0 + 3_000).toISOString(),
  });
  const signed = signTraceDocument(document, keys.privateKeyPem);
  expect(verifyTraceDocument(signed, keys.publicKeyPem).valid).toBe(true);
  expect(signed.entryCount).toBe(4);
  expect(signed.chainHead).toBe(signed.entries[signed.entries.length - 1]?.hash);
  return { keys, signed };
}

function clone(document: TraceDocument): TraceDocument {
  return JSON.parse(JSON.stringify(document)) as TraceDocument;
}

/** Drop `drop` tail entries and repair count+head to the shorter prefix. */
function repairedTruncation(document: TraceDocument, drop: number): TraceDocument {
  const truncated = clone(document);
  truncated.entries = truncated.entries.slice(0, truncated.entries.length - drop);
  truncated.entryCount = truncated.entries.length;
  truncated.chainHead = truncated.entries[truncated.entries.length - 1]?.hash ?? "GENESIS";
  return truncated;
}

/** Recompute every entry hash/link over the (already truncated) entries. */
function rehash(document: TraceDocument): TraceDocument {
  let prev = "GENESIS";
  for (const entry of document.entries) {
    entry.prevHash = prev;
    entry.hash = computeTraceEntryHash(entry);
    prev = entry.hash;
  }
  document.chainHead = prev;
  document.entryCount = document.entries.length;
  return document;
}

describe("T-132 trace head attestation defeats tail truncation", () => {
  it("rejects a bare tail truncation via chain_head_mismatch", () => {
    const { keys, signed } = buildSignedTrace();
    for (const drop of [1, 2]) {
      const truncated = clone(signed);
      truncated.entries = truncated.entries.slice(0, truncated.entries.length - drop);
      // entryCount and chainHead deliberately left stale.
      const result = verifyTraceDocument(truncated, keys.publicKeyPem);
      expect(result.valid).toBe(false);
      expect(result.chainValid).toBe(false);
      expect(result.signatureValid).toBe(false);
      expect(result.reason).toBe("chain_head_mismatch");
    }
  });

  it("rejects tail truncation repaired with count+head at the signature", () => {
    const { keys, signed } = buildSignedTrace();
    for (const drop of [1, 2, 3]) {
      const truncated = repairedTruncation(signed, drop);
      const result = verifyTraceDocument(truncated, keys.publicKeyPem);
      expect(result.valid).toBe(false);
      // The repaired prefix is an internally consistent chain...
      expect(result.chainValid).toBe(true);
      // ...but entryCount/chainHead/entries are inside the signed body, so
      // repairing them changes the signed bytes and Ed25519 must fail.
      expect(result.signatureValid).toBe(false);
      expect(result.reason).toBe("signature_invalid:ed25519_verification_failed");
    }
  });

  it("rejects a repaired truncation even after editing and rehashing the prefix", () => {
    const { keys, signed } = buildSignedTrace();
    const attacker = repairedTruncation(signed, 1);
    // Not just drop-and-repair: rewrite a surviving entry, recompute the
    // whole retained chain, and repair count+head again.
    const surviving = attacker.entries[1];
    if (!surviving) throw new Error("expected a surviving entry to edit");
    surviving.reason = "attacker rewritten reason";
    rehash(attacker);
    const result = verifyTraceDocument(attacker, keys.publicKeyPem);
    expect(result.valid).toBe(false);
    expect(result.chainValid).toBe(true);
    expect(result.signatureValid).toBe(false);
    expect(result.reason).toBe("signature_invalid:ed25519_verification_failed");
  });

  it("rejects a repaired truncation re-signed with an attacker key under the genuine key", () => {
    const { keys, signed } = buildSignedTrace();
    const attackerKeys = generateEd25519Keypair();
    const resigned = signTraceDocument(repairedTruncation(signed, 1), attackerKeys.privateKeyPem);
    // Control: the re-signed document is genuinely well-formed for the
    // attacker's own key, so the rejection below is the trust anchor at
    // work, not a malformed-document artefact.
    expect(verifyTraceDocument(clone(resigned), attackerKeys.publicKeyPem).valid).toBe(true);
    const result = verifyTraceDocument(clone(resigned), keys.publicKeyPem);
    expect(result.valid).toBe(false);
    expect(result.chainValid).toBe(true);
    expect(result.signatureValid).toBe(false);
    expect(result.reason).toBe("signature_invalid:signer_fingerprint_mismatch");
  });

  it("rejects repairing only one of entryCount / chainHead", () => {
    const { keys, signed } = buildSignedTrace();

    const countOnly = repairedTruncation(signed, 1);
    countOnly.chainHead = signed.chainHead;
    const countOnlyResult = verifyTraceDocument(countOnly, keys.publicKeyPem);
    expect(countOnlyResult.valid).toBe(false);
    expect(countOnlyResult.reason).toBe("chain_head_mismatch");

    const headOnly = repairedTruncation(signed, 1);
    headOnly.entryCount = signed.entryCount;
    const headOnlyResult = verifyTraceDocument(headOnly, keys.publicKeyPem);
    expect(headOnlyResult.valid).toBe(false);
    expect(headOnlyResult.reason).toBe("chain_head_mismatch");
  });
});
