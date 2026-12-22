/**
 * Cross-language S2 approval-ticket conformance corpus.
 *
 * `src/receipts/vectors/approval-s2-vectors-v1.json` is built from fixed
 * test-only Ed25519 seeds and consumed by both this suite and
 * `crates/dirgha-core/tests/approval_parity.rs`. It pins:
 *   - `computeActionHash` / `s2ActionHash` (JCS of `{tool, input}`)
 *   - `verifyS2ApprovalToken` in `src/safety/lokahi-conformance.ts`
 *   - `verifyVoteTicket` in
 *     `packages/control-plane/src/approvals/ticket.ts`, including every
 *     `VoteTicketReason` branch, the ring-fingerprint rule and the exact
 *     reason strings.
 *
 * Regenerate with:
 *   GEN_APPROVAL_S2_VECTORS=1 npx vitest run \
 *     src/receipts/__tests__/approval-s2-vectors.test.ts \
 *     --config vitest.offline.config.ts --no-file-parallelism --maxWorkers=1
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { createPublicKey } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { sha256Hex } from "../index.js";
import {
  computeActionHash,
  verifyS2ApprovalToken,
  type S2ApprovalTicket,
  type S2ApprovalVerifyOptions,
} from "../../safety/lokahi-conformance.js";
import {
  s2ActionHash,
  verifyVoteTicket,
  S2_TICKET_VERSION,
  TICKET_CLOCK_SKEW_MS,
  type VerifyVoteTicketInput,
} from "../../../packages/control-plane/src/approvals/ticket.js";
import {
  APPROVAL_CORPUS_SCHEMA,
  buildApprovalCorpus,
  type ApprovalCorpus,
  type ApprovalKeyRecord,
} from "./support/approval-s2-vectors.js";

const VECTOR_PATH = resolve(
  process.cwd(),
  "src/receipts/vectors/approval-s2-vectors-v1.json",
);
const REGENERATE = process.env.GEN_APPROVAL_S2_VECTORS === "1";

const built = buildApprovalCorpus();
if (REGENERATE) {
  writeFileSync(VECTOR_PATH, `${JSON.stringify(built, null, 2)}\n`);
}

const vectors = JSON.parse(readFileSync(VECTOR_PATH, "utf8")) as ApprovalCorpus;

function fingerprintOfPem(publicKeyPem: string): string | null {
  try {
    const der = createPublicKey(publicKeyPem).export({ type: "spki", format: "der" });
    return sha256Hex(Buffer.from(der));
  } catch {
    return null;
  }
}

function keyById(approverId: string): ApprovalKeyRecord {
  const found = Object.values(vectors.keys).find((key) => key.approverId === approverId);
  if (!found) throw new Error(`missing corpus key ${approverId}`);
  return found;
}

describe("S2 approval-ticket conformance vectors", () => {
  it("is the deterministic output of this generator", () => {
    expect(vectors).toEqual(built);
  });

  it("declares the shared contract, vocabulary and constants", () => {
    expect(vectors.schema).toBe(APPROVAL_CORPUS_SCHEMA);
    expect(vectors.ticketVersion).toBe(S2_TICKET_VERSION);
    expect(vectors.ticketClockSkewMs).toBe(TICKET_CLOCK_SKEW_MS);
    expect(vectors.vote_reason_vocabulary).toEqual([
      "approver_ring_not_configured",
      "approver_ring_invalid",
      "ticket_missing",
      "ticket_malformed",
      "ticket_algorithm_unsupported",
      "ticket_algorithm_unimplemented",
      "ticket_expired",
      "ticket_future_timestamp",
      "ticket_action_mismatch",
      "ticket_approval_mismatch",
      "ticket_approver_mismatch",
      "ticket_approver_not_registered",
      "ticket_signature_missing",
      "ticket_signature_malformed",
      "ticket_key_not_in_ring",
      "ticket_signature_invalid",
      "ticket_replayed",
    ]);
    expect(vectors.s2_cases.length).toBeGreaterThanOrEqual(25);
    expect(vectors.vote_cases.length).toBeGreaterThanOrEqual(35);
    expect(vectors.pem_cases.length).toBeGreaterThanOrEqual(8);
  });

  it("binds the same action digest in both action-hash helpers", () => {
    expect(vectors.action_vectors.length).toBeGreaterThanOrEqual(4);
    for (const entry of vectors.action_vectors) {
      expect(computeActionHash(entry.tool, entry.input), entry.name).toBe(entry.expected);
      expect(s2ActionHash(entry.tool, entry.input), entry.name).toBe(entry.expected);
      expect(entry.expected, entry.name).toMatch(/^[0-9a-f]{64}$/);
    }
  });

  it("parses and fingerprints the shared SPKI PEM cases", () => {
    for (const entry of vectors.pem_cases) {
      expect(fingerprintOfPem(entry.publicKeyPem), entry.name).toBe(entry.fingerprint);
    }
    for (const key of Object.values(vectors.keys)) {
      expect(fingerprintOfPem(key.publicKeyPem), key.approverId).toBe(key.fingerprint);
    }
  });

  it("matches the frozen verifyS2ApprovalToken verdict for every case", () => {
    for (const entry of vectors.s2_cases) {
      const usedNonces = new Set<string>(entry.usedNonces ?? []);
      const options: S2ApprovalVerifyOptions = {
        tool: entry.options.tool,
        input: entry.options.input,
        trustedApproverPublicKeysPem: entry.options.trustedApproverPublicKeysPem,
        usedNonces,
        now: new Date(entry.now),
      };
      if (entry.options.actionHash !== undefined) {
        options.actionHash = entry.options.actionHash;
      }
      if (entry.options.agentKeyFingerprint !== undefined) {
        options.agentKeyFingerprint = entry.options.agentKeyFingerprint;
      }
      const result = verifyS2ApprovalToken(
        entry.ticket as S2ApprovalTicket | null,
        options,
      );
      expect(result.approved, `${entry.name}: ${result.reason}`).toBe(
        entry.expected.approved,
      );
      expect(result.reason, entry.name).toBe(entry.expected.reason);
      expect(result.approverId, entry.name).toBe(entry.expected.approverId);
    }
  });

  it("records a nonce only after a successful S2 verification", () => {
    const valid = vectors.s2_cases.find((entry) => entry.name === "valid_modern_ticket");
    expect(valid).toBeDefined();
    const usedNonces = new Set<string>();
    const options: S2ApprovalVerifyOptions = {
      tool: valid!.options.tool,
      input: valid!.options.input,
      trustedApproverPublicKeysPem: valid!.options.trustedApproverPublicKeysPem,
      usedNonces,
      now: new Date(valid!.now),
    };
    const first = verifyS2ApprovalToken(valid!.ticket as S2ApprovalTicket, options);
    expect(first.approved).toBe(true);
    const nonce = String((valid!.ticket as Record<string, unknown>).nonce);
    expect(usedNonces.has(nonce)).toBe(true);
    const second = verifyS2ApprovalToken(valid!.ticket as S2ApprovalTicket, options);
    expect(second.approved).toBe(false);
    expect(second.reason).toBe("s2_approval_replay_detected");

    const refusedNonces = new Set<string>();
    const refused = vectors.s2_cases.find(
      (entry) => entry.name === "expired_before",
    );
    expect(refused).toBeDefined();
    const refusedResult = verifyS2ApprovalToken(
      refused!.ticket as S2ApprovalTicket,
      {
        tool: refused!.options.tool,
        input: refused!.options.input,
        trustedApproverPublicKeysPem:
          refused!.options.trustedApproverPublicKeysPem,
        usedNonces: refusedNonces,
        now: new Date(refused!.now),
      },
    );
    expect(refusedResult.approved).toBe(false);
    expect(refusedNonces.size).toBe(0);
  });

  it("matches the frozen verifyVoteTicket verdict for every case", () => {
    for (const entry of vectors.vote_cases) {
      const verificationInput: VerifyVoteTicketInput = {
        ticket: entry.input.ticket as VerifyVoteTicketInput["ticket"],
        ring: entry.input.ring as VerifyVoteTicketInput["ring"],
        approvalId: entry.input.approvalId,
        tool: entry.input.tool,
        input: entry.input.input,
        approverId: entry.input.approverId,
        now: new Date(entry.now),
      };
      const result = verifyVoteTicket(verificationInput);
      expect(result.ok, `${entry.name}: ${result.ok ? "ok" : result.reason}`).toBe(
        entry.expected.ok,
      );
      if (!result.ok) {
        expect(result.reason, entry.name).toBe(entry.expected.reason);
      } else {
        expect(result.approverId, entry.name).toBe(entry.expected.approverId);
        expect(result.approverKeyFingerprint, entry.name).toBe(
          entry.expected.approverKeyFingerprint,
        );
        expect(result.nonce, entry.name).toBe(entry.expected.nonce);
        expect(result.ticketVersion, entry.name).toBe(entry.expected.ticketVersion);
        // The success fingerprint is the registered key's SPKI fingerprint.
        expect(result.approverKeyFingerprint, entry.name).toBe(
          keyById(result.approverId).fingerprint,
        );
      }
    }
  });

  it("covers every VoteTicketReason branch in the frozen corpus", () => {
    const seen = new Set<string>();
    for (const entry of vectors.vote_cases) {
      if (entry.expected.reason !== undefined) seen.add(entry.expected.reason);
    }
    const expectedFromFunction = vectors.vote_reason_vocabulary.filter(
      (reason) => reason !== "ticket_replayed",
    );
    expect([...seen].sort()).toEqual([...expectedFromFunction].sort());
  });
});
