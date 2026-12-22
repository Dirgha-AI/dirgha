/**
 * Deterministic builder for the cross-language S2 approval-ticket corpus
 * (`src/receipts/vectors/approval-s2-vectors-v1.json`).
 *
 * Every key is derived from a fixed test-only 32-byte seed and every timestamp,
 * nonce and payload is frozen, so the corpus is reproducible byte-for-byte. The
 * corpus is consumed by:
 *   - `src/receipts/__tests__/approval-s2-vectors.test.ts` (TS)
 *   - `crates/dirgha-core/tests/approval_parity.rs` (Rust)
 *
 * It pins both verifiers:
 *   - `verifyS2ApprovalToken` / `computeActionHash` in
 *     `src/safety/lokahi-conformance.ts`
 *   - `verifyVoteTicket` / `s2ActionHash` in
 *     `packages/control-plane/src/approvals/ticket.ts`
 *
 * Licensed under the Apache License, Version 2.0.
 */

import {
  createHash,
  createPrivateKey,
  createPublicKey,
  sign as cryptoSign,
  type KeyObject,
} from "node:crypto";
import { canonicalizeJcs, sha256Hex } from "../../index.js";
import { s2ActionHash } from "../../../../packages/control-plane/src/approvals/ticket.js";

export const APPROVAL_CORPUS_SCHEMA = "dirgha.approval-s2-vectors/v1";
export const APPROVAL_CLOCK = "2026-12-22T00:00:00.000Z";
export const APPROVAL_TOOL = "shell";
export const APPROVAL_INPUT = {
  command: "deploy",
  target: "prod",
  flags: ["--force", "--audit"],
  dryRun: false,
};
export const APPROVAL_ID = "appr_01J9Z6K3M8Q2V7W4T5X6Y7Z8A9";

const ED25519_PKCS8_PREFIX = Buffer.from("302e020100300506032b657004220420", "hex");

/** Fixed test-only seeds; no real key material. */
export const APPROVAL_SEEDS = {
  approverA: 0x61,
  approverB: 0x62,
  agent: 0x63,
  untrusted: 0x64,
} as const;

export interface ApprovalTestKey {
  approverId: string;
  seed: number;
  privateKey: KeyObject;
  publicKeyPem: string;
  fingerprint: string;
}

export interface ApprovalKeyRecord {
  approverId: string;
  publicKeyPem: string;
  fingerprint: string;
}

export interface ActionVector {
  name: string;
  tool: string;
  input?: unknown;
  expected: string;
}

export interface S2CaseOptions {
  tool: string;
  input?: unknown;
  actionHash?: string;
  trustedApproverPublicKeysPem: string[];
  agentKeyFingerprint?: string;
}

export interface S2Expected {
  approved: boolean;
  reason?: string;
  approverId?: string;
}

export interface S2Case {
  name: string;
  ticket: unknown;
  options: S2CaseOptions;
  usedNonces?: string[];
  now: string;
  expected: S2Expected;
  note?: string;
}

export interface VoteCaseInput {
  ticket: unknown;
  ring: unknown;
  approvalId: string;
  tool: string;
  input?: unknown;
  approverId: string;
}

export interface VoteExpected {
  ok: boolean;
  reason?: string;
  approverId?: string;
  approverKeyFingerprint?: string;
  nonce?: string;
  ticketVersion?: string;
}

export interface VoteCase {
  name: string;
  input: VoteCaseInput;
  now: string;
  expected: VoteExpected;
  note?: string;
}

export interface PemCase {
  name: string;
  publicKeyPem: string;
  fingerprint: string | null;
}

export interface ApprovalCorpus {
  schema: string;
  clock: string;
  tool: string;
  input: unknown;
  approvalId: string;
  ticketVersion: string;
  ticketClockSkewMs: number;
  keys: Record<string, ApprovalKeyRecord>;
  pem_cases: PemCase[];
  action_vectors: ActionVector[];
  s2_cases: S2Case[];
  vote_cases: VoteCase[];
  vote_reason_vocabulary: string[];
}

function keyFor(approverId: string, seed: number): ApprovalTestKey {
  const der = Buffer.concat([ED25519_PKCS8_PREFIX, Buffer.alloc(32, seed)]);
  const privateKey = createPrivateKey({ key: der, format: "der", type: "pkcs8" });
  const publicKey = createPublicKey(privateKey);
  const spkiDer = publicKey.export({ format: "der", type: "spki" });
  return {
    approverId,
    seed,
    privateKey,
    publicKeyPem: publicKey.export({ format: "pem", type: "spki" }).toString(),
    fingerprint: createHash("sha256").update(spkiDer).digest("hex"),
  };
}

function keyRecord(key: ApprovalTestKey): ApprovalKeyRecord {
  return {
    approverId: key.approverId,
    publicKeyPem: key.publicKeyPem,
    fingerprint: key.fingerprint,
  };
}

function nonceFor(label: string): string {
  return sha256Hex(`approval-s2-vector-nonce:${label}`).slice(0, 32);
}

function atOffset(ms: number): string {
  return new Date(Date.parse(APPROVAL_CLOCK) + ms).toISOString();
}

function ringEntry(key: ApprovalTestKey): { approverId: string; publicKeyPem: string } {
  return { approverId: key.approverId, publicKeyPem: key.publicKeyPem };
}

interface MintOptions {
  key: ApprovalTestKey;
  label: string;
  tool?: string;
  input?: unknown;
  issuedAt?: string;
  expiresAt?: string;
  /** `undefined` uses `"ed25519"`, `null` writes JSON null, `omit` removes the field. */
  alg?: string | null | "omit";
  approvalId?: unknown;
  includeApprovalId?: boolean;
  extra?: Record<string, unknown>;
  signWith?: ApprovalTestKey;
  signature?: string;
}

function mintTicket(opts: MintOptions): Record<string, unknown> {
  const tool = opts.tool ?? APPROVAL_TOOL;
  const input = opts.input === undefined ? APPROVAL_INPUT : opts.input;
  const unsigned: Record<string, unknown> = {
    ticketVersion: "lokahi.s2.v1",
    nonce: nonceFor(opts.label),
    tool,
    actionHash: s2ActionHash(tool, input),
    approverId: opts.key.approverId,
    approverKeyFingerprint: opts.key.fingerprint,
    issuedAt: opts.issuedAt ?? APPROVAL_CLOCK,
    expiresAt: opts.expiresAt ?? atOffset(60_000),
    signature_algorithm: "RFC8785-Ed25519",
  };
  if (opts.alg !== "omit") {
    unsigned.alg = opts.alg === undefined ? "ed25519" : opts.alg;
  }
  if (opts.includeApprovalId) {
    unsigned.approvalId = opts.approvalId;
  }
  if (opts.extra) {
    Object.assign(unsigned, opts.extra);
  }
  const signature =
    opts.signature ??
    `ed25519:${cryptoSign(
      null,
      Buffer.from(canonicalizeJcs(unsigned), "utf8"),
      (opts.signWith ?? opts.key).privateKey,
    ).toString("base64")}`;
  return { ...unsigned, signature };
}

function flipBase64Signature(ticket: Record<string, unknown>): Record<string, unknown> {
  const signature = String(ticket.signature);
  const body = signature.slice("ed25519:".length);
  const flipped = `${body[0] === "A" ? "B" : "A"}${body.slice(1)}`;
  return { ...ticket, signature: `ed25519:${flipped}` };
}

function withoutSignature(ticket: Record<string, unknown>): Record<string, unknown> {
  const clone = { ...ticket };
  delete clone.signature;
  return clone;
}

function fanoutKeys(
  tool = APPROVAL_TOOL,
  input: unknown = APPROVAL_INPUT,
  extra: Record<string, unknown> = {},
): S2CaseOptions {
  return {
    tool,
    input,
    trustedApproverPublicKeysPem: [approverA.publicKeyPem],
    ...extra,
  };
}

function voteInput(
  ticket: unknown,
  overrides: Partial<VoteCaseInput> = {},
): VoteCaseInput {
  return {
    ticket,
    ring: [ringEntry(approverA), ringEntry(approverB)],
    approvalId: APPROVAL_ID,
    tool: APPROVAL_TOOL,
    input: APPROVAL_INPUT,
    approverId: approverA.approverId,
    ...overrides,
  };
}

function voteOk(
  ticket: Record<string, unknown>,
  key: ApprovalTestKey = approverA,
): VoteExpected {
  return {
    ok: true,
    approverId: ticket.approverId as string,
    approverKeyFingerprint: key.fingerprint,
    nonce: ticket.nonce as string,
    ticketVersion: "lokahi.s2.v1",
  };
}

const approverA = keyFor("approver-a", APPROVAL_SEEDS.approverA);
const approverB = keyFor("approver-b", APPROVAL_SEEDS.approverB);
const agent = keyFor("agent-self", APPROVAL_SEEDS.agent);
const untrusted = keyFor("untrusted", APPROVAL_SEEDS.untrusted);

const malformedPublicKeyCases = (() => {
  const pem = approverA.publicKeyPem;
  const body = pem.split("\n")[1];
  const wrongDer = Buffer.alloc(44, 0).toString("base64");
  return [
    {
      name: "valid_approver_a",
      publicKeyPem: pem,
      fingerprint: approverA.fingerprint,
    },
    {
      name: "valid_approver_b",
      publicKeyPem: approverB.publicKeyPem,
      fingerprint: approverB.fingerprint,
    },
    {
      name: "valid_crlf_no_trailing_newline",
      publicKeyPem: pem.replace(/\n/g, "\r\n").trimEnd(),
      fingerprint: approverA.fingerprint,
    },
    {
      name: "valid_wrapped_body",
      publicKeyPem: `-----BEGIN PUBLIC KEY-----\n${body.slice(0, 10)}\n${body.slice(10)}\n-----END PUBLIC KEY-----\n`,
      fingerprint: approverA.fingerprint,
    },
    { name: "malformed_empty", publicKeyPem: "", fingerprint: null },
    { name: "malformed_not_pem", publicKeyPem: "not a pem", fingerprint: null },
    {
      name: "malformed_wrong_label",
      publicKeyPem: pem.replace("PUBLIC KEY", "PRIVATE KEY"),
      fingerprint: null,
    },
    {
      name: "malformed_bad_base64",
      publicKeyPem: pem.replace(body, "!!!!"),
      fingerprint: null,
    },
    {
      name: "malformed_wrong_der",
      publicKeyPem: `-----BEGIN PUBLIC KEY-----\n${wrongDer}\n-----END PUBLIC KEY-----\n`,
      fingerprint: null,
    },
    {
      name: "malformed_truncated_der",
      publicKeyPem: `-----BEGIN PUBLIC KEY-----\n${body.slice(0, 20)}\n-----END PUBLIC KEY-----\n`,
      fingerprint: null,
    },
  ] satisfies PemCase[];
})();

/** Deterministic rebuild of the committed corpus. */
export function buildApprovalCorpus(): ApprovalCorpus {
  const validModern = mintTicket({ key: approverA, label: "valid-modern" });
  const validLegacy = mintTicket({
    key: approverA,
    label: "valid-legacy",
    alg: "omit",
  });
  const validWithApprovalId = mintTicket({
    key: approverA,
    label: "valid-approval-id",
    approvalId: APPROVAL_ID,
    includeApprovalId: true,
  });
  const validWithExtras = mintTicket({
    key: approverA,
    label: "valid-extra-fields",
    approvalId: APPROVAL_ID,
    includeApprovalId: true,
    extra: {
      customField: { nested: [1, "two", null] },
      x_note: "signed extra field",
    },
  });
  const validBoundary = mintTicket({
    key: approverA,
    label: "valid-boundaries",
    issuedAt: atOffset(5_000),
  });
  const validWrappedBase64 = (() => {
    const ticket = mintTicket({ key: approverA, label: "valid-wrapped-base64" });
    const signature = String(ticket.signature);
    const body = signature.slice("ed25519:".length);
    const spaced = `${body.slice(0, 12)} \n ! ${body.slice(12)}`;
    return { ...ticket, signature: `ed25519:${spaced}` };
  })();

  const actionVectors: ActionVector[] = [
    {
      name: "default_action",
      tool: APPROVAL_TOOL,
      input: APPROVAL_INPUT,
      expected: s2ActionHash(APPROVAL_TOOL, APPROVAL_INPUT),
    },
    {
      name: "key_order_insensitive",
      tool: APPROVAL_TOOL,
      input: {
        dryRun: false,
        flags: ["--force", "--audit"],
        target: "prod",
        command: "deploy",
      },
      expected: s2ActionHash(APPROVAL_TOOL, APPROVAL_INPUT),
    },
    {
      name: "missing_input_binds_empty_object",
      tool: APPROVAL_TOOL,
      expected: s2ActionHash(APPROVAL_TOOL, undefined),
    },
    {
      name: "null_input_binds_empty_object",
      tool: APPROVAL_TOOL,
      input: null,
      expected: s2ActionHash(APPROVAL_TOOL, null),
    },
    {
      name: "nested_unicode_and_numbers",
      tool: "gpu_compute",
      input: {
        action: "provision",
        gpuType: "H100",
        jurisdiction: "EU",
        units: 2,
        ratio: 0.25,
        note: "euro € / emoji 😀 / quote \" slash \\",
      },
      expected: s2ActionHash("gpu_compute", {
        action: "provision",
        gpuType: "H100",
        jurisdiction: "EU",
        units: 2,
        ratio: 0.25,
        note: "euro € / emoji 😀 / quote \" slash \\",
      }),
    },
  ];

  const s2Cases: S2Case[] = [
    {
      name: "valid_modern_ticket",
      ticket: validModern,
      options: fanoutKeys(),
      usedNonces: [],
      now: APPROVAL_CLOCK,
      expected: { approved: true, approverId: "approver-a" },
      note: "alg=ed25519 is inside the signed bytes",
    },
    {
      name: "valid_legacy_ticket_without_alg",
      ticket: validLegacy,
      options: fanoutKeys(),
      usedNonces: [],
      now: APPROVAL_CLOCK,
      expected: { approved: true, approverId: "approver-a" },
      note: "absent alg resolves to legacy Ed25519 over the signed bytes without alg",
    },
    {
      name: "valid_typed_optional_approval_id",
      ticket: validWithApprovalId,
      options: fanoutKeys(),
      usedNonces: [],
      now: APPROVAL_CLOCK,
      expected: { approved: true, approverId: "approver-a" },
      note: "approvalId is optional and signature-covered",
    },
    {
      name: "valid_unknown_extra_fields_signed",
      ticket: validWithExtras,
      options: fanoutKeys(),
      usedNonces: [],
      now: APPROVAL_CLOCK,
      expected: { approved: true, approverId: "approver-a" },
      note: "unknown extra fields stay in the signed JCS bytes",
    },
    {
      name: "tampered_extra_field_breaks_signature",
      ticket: { ...validWithExtras, x_note: "mutated after signing" },
      options: fanoutKeys(),
      now: APPROVAL_CLOCK,
      expected: { approved: false, reason: "s2_signature_untrusted_or_invalid" },
    },
    {
      name: "removed_signed_approval_id_breaks_signature",
      ticket: (() => {
        const clone = { ...validWithApprovalId };
        delete clone.approvalId;
        return clone;
      })(),
      options: fanoutKeys(),
      now: APPROVAL_CLOCK,
      expected: { approved: false, reason: "s2_signature_untrusted_or_invalid" },
    },
    {
      name: "stripped_alg_breaks_signature",
      ticket: (() => {
        const clone = { ...validModern };
        delete clone.alg;
        return clone;
      })(),
      options: fanoutKeys(),
      now: APPROVAL_CLOCK,
      expected: { approved: false, reason: "s2_signature_untrusted_or_invalid" },
      note: "alg is inside the signed bytes on modern tickets",
    },
    {
      name: "expired_exact_boundary",
      ticket: mintTicket({
        key: approverA,
        label: "expired-exact-boundary",
        expiresAt: APPROVAL_CLOCK,
      }),
      options: fanoutKeys(),
      now: APPROVAL_CLOCK,
      expected: { approved: false, reason: "s2_approval_expired_silence_refusal" },
      note: "expiresAt <= now is expired",
    },
    {
      name: "expired_before",
      ticket: mintTicket({
        key: approverA,
        label: "expired-before",
        issuedAt: atOffset(-120_000),
        expiresAt: atOffset(-1),
      }),
      options: fanoutKeys(),
      now: APPROVAL_CLOCK,
      expected: { approved: false, reason: "s2_approval_expired_silence_refusal" },
    },
    {
      name: "malformed_expires_at",
      ticket: mintTicket({
        key: approverA,
        label: "malformed-expires-at",
        expiresAt: "not-a-date",
      }),
      options: fanoutKeys(),
      now: APPROVAL_CLOCK,
      expected: { approved: false, reason: "s2_approval_expired_silence_refusal" },
    },
    {
      name: "future_timestamp_over_skew",
      ticket: mintTicket({
        key: approverA,
        label: "future-over-skew",
        issuedAt: atOffset(5_001),
      }),
      options: fanoutKeys(),
      now: APPROVAL_CLOCK,
      expected: { approved: false, reason: "s2_approval_future_timestamp" },
      note: "5001ms in the future exceeds the 5000ms clock skew",
    },
    {
      name: "future_timestamp_at_skew_boundary_allowed",
      ticket: validBoundary,
      options: fanoutKeys(),
      usedNonces: [],
      now: APPROVAL_CLOCK,
      expected: { approved: true, approverId: "approver-a" },
      note: "5000ms in the future is tolerated (strict > check)",
    },
    {
      name: "missing_ticket_null",
      ticket: null,
      options: fanoutKeys(),
      now: APPROVAL_CLOCK,
      expected: { approved: false, reason: "s2_approval_missing" },
    },
    {
      name: "wrong_ticket_version_is_missing",
      ticket: { ...validModern, ticketVersion: "lokahi.s2.v2" },
      options: fanoutKeys(),
      now: APPROVAL_CLOCK,
      expected: { approved: false, reason: "s2_approval_missing" },
    },
    {
      name: "alg_empty_string",
      ticket: { ...validModern, alg: "" },
      options: fanoutKeys(),
      now: APPROVAL_CLOCK,
      expected: { approved: false, reason: "unsupported_signature_alg:" },
    },
    {
      name: "alg_unknown",
      ticket: { ...validModern, alg: "rsa-2048" },
      options: fanoutKeys(),
      now: APPROVAL_CLOCK,
      expected: { approved: false, reason: "unsupported_signature_alg:rsa-2048" },
    },
    {
      name: "alg_null",
      ticket: { ...validModern, alg: null },
      options: fanoutKeys(),
      now: APPROVAL_CLOCK,
      expected: { approved: false, reason: "unsupported_signature_alg:null" },
    },
    {
      name: "alg_ml_dsa_44_unimplemented",
      ticket: { ...validModern, alg: "ml-dsa-44" },
      options: fanoutKeys(),
      now: APPROVAL_CLOCK,
      expected: { approved: false, reason: "signature_alg_unimplemented:ml-dsa-44" },
    },
    {
      name: "alg_ml_dsa_65_unimplemented",
      ticket: { ...validModern, alg: "ml-dsa-65" },
      options: fanoutKeys(),
      now: APPROVAL_CLOCK,
      expected: { approved: false, reason: "signature_alg_unimplemented:ml-dsa-65" },
    },
    {
      name: "alg_before_trusted_and_expiry",
      ticket: { ...validModern, alg: "ml-dsa-44", expiresAt: atOffset(-1) },
      options: {
        tool: APPROVAL_TOOL,
        input: APPROVAL_INPUT,
        trustedApproverPublicKeysPem: [],
      },
      now: APPROVAL_CLOCK,
      expected: { approved: false, reason: "signature_alg_unimplemented:ml-dsa-44" },
      note: "alg dispatch precedes trusted-key and expiry checks",
    },
    {
      name: "no_trusted_approvers",
      ticket: validModern,
      options: {
        tool: APPROVAL_TOOL,
        input: APPROVAL_INPUT,
        trustedApproverPublicKeysPem: [],
      },
      now: APPROVAL_CLOCK,
      expected: { approved: false, reason: "no_trusted_approvers_configured" },
    },
    {
      name: "expired_before_action_hash_mismatch",
      ticket: mintTicket({
        key: approverA,
        label: "expired-before-action",
        expiresAt: atOffset(-1),
      }),
      options: fanoutKeys(APPROVAL_TOOL, { command: "other" }),
      now: APPROVAL_CLOCK,
      expected: { approved: false, reason: "s2_approval_expired_silence_refusal" },
      note: "expiry precedes action-hash comparison",
    },
    {
      name: "future_before_action_hash_mismatch",
      ticket: mintTicket({
        key: approverA,
        label: "future-before-action",
        issuedAt: atOffset(5_001),
      }),
      options: fanoutKeys(APPROVAL_TOOL, { command: "other" }),
      now: APPROVAL_CLOCK,
      expected: { approved: false, reason: "s2_approval_future_timestamp" },
    },
    {
      name: "wrong_tool",
      ticket: validModern,
      options: fanoutKeys("fs_write"),
      now: APPROVAL_CLOCK,
      expected: { approved: false, reason: "s2_action_hash_mismatch" },
    },
    {
      name: "wrong_input_payload",
      ticket: validModern,
      options: fanoutKeys(APPROVAL_TOOL, {
        command: "deploy",
        target: "staging",
        flags: ["--force", "--audit"],
        dryRun: false,
      }),
      now: APPROVAL_CLOCK,
      expected: { approved: false, reason: "s2_action_hash_mismatch" },
    },
    {
      name: "explicit_action_hash_overrides_input_recompute",
      ticket: validModern,
      options: fanoutKeys(APPROVAL_TOOL, { command: "different-input" }, {
        actionHash: s2ActionHash(APPROVAL_TOOL, APPROVAL_INPUT),
      }),
      usedNonces: [],
      now: APPROVAL_CLOCK,
      expected: { approved: true, approverId: "approver-a" },
      note: "opts.actionHash is used instead of recomputing tool+input; ticket.tool still compared",
    },
    {
      name: "explicit_action_hash_mismatch",
      ticket: validModern,
      options: fanoutKeys(APPROVAL_TOOL, APPROVAL_INPUT, {
        actionHash: s2ActionHash(APPROVAL_TOOL, { command: "other" }),
      }),
      now: APPROVAL_CLOCK,
      expected: { approved: false, reason: "s2_action_hash_mismatch" },
    },
    {
      name: "self_approval_forbidden",
      ticket: mintTicket({ key: agent, label: "self-approval" }),
      options: {
        tool: APPROVAL_TOOL,
        input: APPROVAL_INPUT,
        trustedApproverPublicKeysPem: [agent.publicKeyPem],
        agentKeyFingerprint: agent.fingerprint,
      },
      now: APPROVAL_CLOCK,
      expected: { approved: false, reason: "s2_self_approval_forbidden" },
    },
    {
      name: "self_approval_before_replay_and_signature_format",
      ticket: mintTicket({
        key: agent,
        label: "self-before-replay",
        signature: "rsa:not-ed25519",
      }),
      options: {
        tool: APPROVAL_TOOL,
        input: APPROVAL_INPUT,
        trustedApproverPublicKeysPem: [agent.publicKeyPem],
        agentKeyFingerprint: agent.fingerprint,
      },
      usedNonces: [nonceFor("self-before-replay")],
      now: APPROVAL_CLOCK,
      expected: { approved: false, reason: "s2_self_approval_forbidden" },
    },
    {
      name: "replay_detected",
      ticket: validModern,
      options: fanoutKeys(),
      usedNonces: [String(validModern.nonce)],
      now: APPROVAL_CLOCK,
      expected: { approved: false, reason: "s2_approval_replay_detected" },
    },
    {
      name: "replay_before_signature_format",
      ticket: mintTicket({
        key: approverA,
        label: "replay-before-signature",
        signature: "rsa:not-ed25519",
      }),
      options: fanoutKeys(),
      usedNonces: [nonceFor("replay-before-signature")],
      now: APPROVAL_CLOCK,
      expected: { approved: false, reason: "s2_approval_replay_detected" },
    },
    {
      name: "signature_missing",
      ticket: withoutSignature(mintTicket({ key: approverA, label: "signature-missing" })),
      options: fanoutKeys(),
      now: APPROVAL_CLOCK,
      expected: { approved: false, reason: "s2_signature_format_invalid" },
    },
    {
      name: "signature_empty_string",
      ticket: { ...validModern, signature: "" },
      options: fanoutKeys(),
      now: APPROVAL_CLOCK,
      expected: { approved: false, reason: "s2_signature_format_invalid" },
    },
    {
      name: "signature_wrong_prefix",
      ticket: { ...validModern, signature: "rsa:QUJD" },
      options: fanoutKeys(),
      now: APPROVAL_CLOCK,
      expected: { approved: false, reason: "s2_signature_format_invalid" },
    },
    {
      name: "signature_prefix_without_colon",
      ticket: { ...validModern, signature: "ed25519" },
      options: fanoutKeys(),
      now: APPROVAL_CLOCK,
      expected: { approved: false, reason: "s2_signature_format_invalid" },
    },
    {
      name: "signature_empty_base64_body",
      ticket: { ...validModern, signature: "ed25519:" },
      options: fanoutKeys(),
      now: APPROVAL_CLOCK,
      expected: { approved: false, reason: "s2_signature_untrusted_or_invalid" },
      note: "format passes; zero decoded bytes fail verification",
    },
    {
      name: "signature_only_punctuation_decodes_empty",
      ticket: { ...validModern, signature: "ed25519:!!!!" },
      options: fanoutKeys(),
      now: APPROVAL_CLOCK,
      expected: { approved: false, reason: "s2_signature_untrusted_or_invalid" },
    },
    {
      name: "signature_invalid_bytes",
      ticket: flipBase64Signature(validModern),
      options: fanoutKeys(),
      now: APPROVAL_CLOCK,
      expected: { approved: false, reason: "s2_signature_untrusted_or_invalid" },
    },
    {
      name: "untrusted_key",
      ticket: mintTicket({ key: untrusted, label: "untrusted-key" }),
      options: fanoutKeys(),
      now: APPROVAL_CLOCK,
      expected: { approved: false, reason: "s2_signature_untrusted_or_invalid" },
    },
    {
      name: "malformed_trusted_pem_only",
      ticket: validModern,
      options: {
        tool: APPROVAL_TOOL,
        input: APPROVAL_INPUT,
        trustedApproverPublicKeysPem: ["not a pem"],
      },
      now: APPROVAL_CLOCK,
      expected: { approved: false, reason: "s2_signature_untrusted_or_invalid" },
    },
    {
      name: "malformed_then_valid_trusted_pem_still_verifies",
      ticket: validModern,
      options: {
        tool: APPROVAL_TOOL,
        input: APPROVAL_INPUT,
        trustedApproverPublicKeysPem: ["not a pem", approverA.publicKeyPem],
      },
      usedNonces: [],
      now: APPROVAL_CLOCK,
      expected: { approved: true, approverId: "approver-a" },
    },
    {
      name: "valid_ticket_signature_with_ignored_whitespace",
      ticket: validWrappedBase64,
      options: fanoutKeys(),
      usedNonces: [],
      now: APPROVAL_CLOCK,
      expected: { approved: true, approverId: "approver-a" },
      note: "Node Buffer.from(base64) ignores whitespace and non-alphabet bytes",
    },
  ];

  const validVote = mintTicket({
    key: approverA,
    label: "vote-valid",
    approvalId: APPROVAL_ID,
    includeApprovalId: true,
  });
  const validVoteLegacy = mintTicket({
    key: approverA,
    label: "vote-valid-legacy",
    alg: "omit",
  });
  const validVoteWithoutApprovalId = mintTicket({
    key: approverA,
    label: "vote-valid-no-approval-id",
  });
  const validVoteExtras = mintTicket({
    key: approverA,
    label: "vote-valid-extras",
    approvalId: APPROVAL_ID,
    includeApprovalId: true,
    extra: { customField: { nested: [1, "two", null] }, x_note: "signed extra field" },
  });

  const voteCases: VoteCase[] = [
    {
      name: "valid_modern_ticket_with_approval_id",
      input: voteInput(validVote),
      now: APPROVAL_CLOCK,
      expected: voteOk(validVote),
    },
    {
      name: "valid_legacy_ticket_without_alg",
      input: voteInput(validVoteLegacy),
      now: APPROVAL_CLOCK,
      expected: voteOk(validVoteLegacy),
    },
    {
      name: "valid_ticket_without_optional_approval_id",
      input: voteInput(validVoteWithoutApprovalId),
      now: APPROVAL_CLOCK,
      expected: voteOk(validVoteWithoutApprovalId),
      note: "approvalId is optional for tickets minted by the local S2 issuer",
    },
    {
      name: "valid_unknown_extra_fields_signed",
      input: voteInput(validVoteExtras),
      now: APPROVAL_CLOCK,
      expected: voteOk(validVoteExtras),
    },
    {
      name: "tampered_extra_field_breaks_signature",
      input: voteInput({ ...validVoteExtras, x_note: "mutated after signing" }),
      now: APPROVAL_CLOCK,
      expected: { ok: false, reason: "ticket_signature_invalid" },
    },
    {
      name: "valid_signature_with_ignored_whitespace",
      input: voteInput(validWrappedBase64),
      now: APPROVAL_CLOCK,
      expected: voteOk(validWrappedBase64),
    },
    {
      name: "ring_not_configured_null",
      input: voteInput(validVote, { ring: null }),
      now: APPROVAL_CLOCK,
      expected: { ok: false, reason: "approver_ring_not_configured" },
    },
    {
      name: "ring_not_configured_empty",
      input: voteInput(validVote, { ring: [] }),
      now: APPROVAL_CLOCK,
      expected: { ok: false, reason: "approver_ring_not_configured" },
    },
    {
      name: "ring_invalid_before_ticket_missing",
      input: voteInput(null, { ring: [{ approverId: "", publicKeyPem: approverA.publicKeyPem }] }),
      now: APPROVAL_CLOCK,
      expected: { ok: false, reason: "approver_ring_invalid" },
      note: "ring validation precedes the ticket check",
    },
    {
      name: "ring_invalid_empty_approver_id",
      input: voteInput(validVote, {
        ring: [{ approverId: "", publicKeyPem: approverA.publicKeyPem }],
      }),
      now: APPROVAL_CLOCK,
      expected: { ok: false, reason: "approver_ring_invalid" },
    },
    {
      name: "ring_invalid_whitespace_approver_id",
      input: voteInput(validVote, {
        ring: [{ approverId: "   ", publicKeyPem: approverA.publicKeyPem }],
      }),
      now: APPROVAL_CLOCK,
      expected: { ok: false, reason: "approver_ring_invalid" },
    },
    {
      name: "ring_invalid_empty_pem",
      input: voteInput(validVote, {
        ring: [{ approverId: "approver-a", publicKeyPem: "" }],
      }),
      now: APPROVAL_CLOCK,
      expected: { ok: false, reason: "approver_ring_invalid" },
    },
    {
      name: "ring_invalid_malformed_pem",
      input: voteInput(validVote, {
        ring: [{ approverId: approverA.approverId, publicKeyPem: "not a pem" }],
      }),
      now: APPROVAL_CLOCK,
      expected: { ok: false, reason: "approver_ring_invalid" },
    },
    {
      name: "ring_invalid_wrong_label_pem",
      input: voteInput(validVote, {
        ring: [
          {
            approverId: approverA.approverId,
            publicKeyPem: approverA.publicKeyPem.replace("PUBLIC KEY", "PRIVATE KEY"),
          },
        ],
      }),
      now: APPROVAL_CLOCK,
      expected: { ok: false, reason: "approver_ring_invalid" },
    },
    {
      name: "ring_invalid_wrong_der_pem",
      input: voteInput(validVote, {
        ring: [
          {
            approverId: approverA.approverId,
            publicKeyPem: `-----BEGIN PUBLIC KEY-----\n${Buffer.alloc(44, 0).toString("base64")}\n-----END PUBLIC KEY-----\n`,
          },
        ],
      }),
      now: APPROVAL_CLOCK,
      expected: { ok: false, reason: "approver_ring_invalid" },
    },
    {
      name: "ring_invalid_duplicate_id",
      input: voteInput(validVote, {
        ring: [ringEntry(approverA), ringEntry(approverA)],
      }),
      now: APPROVAL_CLOCK,
      expected: { ok: false, reason: "approver_ring_invalid" },
    },
    {
      name: "ring_invalid_non_object_entry",
      input: voteInput(validVote, {
        ring: [ringEntry(approverA), "not-an-entry"],
      }),
      now: APPROVAL_CLOCK,
      expected: { ok: false, reason: "approver_ring_invalid" },
    },
    {
      name: "ticket_missing_null",
      input: voteInput(null),
      now: APPROVAL_CLOCK,
      expected: { ok: false, reason: "ticket_missing" },
    },
    {
      name: "ticket_missing_primitive",
      input: voteInput("not-an-object"),
      now: APPROVAL_CLOCK,
      expected: { ok: false, reason: "ticket_missing" },
    },
    {
      name: "ticket_missing_array",
      input: voteInput([1, 2, 3]),
      now: APPROVAL_CLOCK,
      expected: { ok: false, reason: "ticket_malformed" },
      note: "arrays are typeof object in JS, then lack ticketVersion",
    },
    {
      name: "ticket_malformed_wrong_version",
      input: voteInput({ ...validVote, ticketVersion: "lokahi.s2.v2" }),
      now: APPROVAL_CLOCK,
      expected: { ok: false, reason: "ticket_malformed" },
    },
    {
      name: "ticket_malformed_missing_nonce",
      input: voteInput((() => {
        const clone = { ...validVote };
        delete clone.nonce;
        return clone;
      })()),
      now: APPROVAL_CLOCK,
      expected: { ok: false, reason: "ticket_malformed" },
    },
    {
      name: "ticket_malformed_whitespace_tool",
      input: voteInput({ ...validVote, tool: "   " }),
      now: APPROVAL_CLOCK,
      expected: { ok: false, reason: "ticket_malformed" },
    },
    {
      name: "ticket_malformed_missing_fingerprint",
      input: voteInput((() => {
        const clone = { ...validVote };
        delete clone.approverKeyFingerprint;
        return clone;
      })()),
      now: APPROVAL_CLOCK,
      expected: { ok: false, reason: "ticket_malformed" },
    },
    {
      name: "ticket_malformed_non_string_signature",
      input: voteInput({ ...validVote, signature: 12345 }),
      now: APPROVAL_CLOCK,
      expected: { ok: false, reason: "ticket_malformed" },
      note: "a missing/non-string signature is malformed, not signature_missing",
    },
    {
      name: "ticket_malformed_unparseable_issued_at",
      input: voteInput({ ...validVote, issuedAt: "not-a-date" }),
      now: APPROVAL_CLOCK,
      expected: { ok: false, reason: "ticket_malformed" },
    },
    {
      name: "ticket_malformed_version_before_alg",
      input: voteInput({ ...validVote, ticketVersion: "nope", alg: "rsa-2048" }),
      now: APPROVAL_CLOCK,
      expected: { ok: false, reason: "ticket_malformed" },
    },
    {
      name: "ticket_algorithm_unimplemented_ml_dsa_44",
      input: voteInput({ ...validVote, alg: "ml-dsa-44" }),
      now: APPROVAL_CLOCK,
      expected: { ok: false, reason: "ticket_algorithm_unimplemented" },
    },
    {
      name: "ticket_algorithm_unimplemented_ml_dsa_65",
      input: voteInput({ ...validVote, alg: "ml-dsa-65" }),
      now: APPROVAL_CLOCK,
      expected: { ok: false, reason: "ticket_algorithm_unimplemented" },
    },
    {
      name: "ticket_algorithm_unsupported_unknown",
      input: voteInput({ ...validVote, alg: "rsa-2048" }),
      now: APPROVAL_CLOCK,
      expected: { ok: false, reason: "ticket_algorithm_unsupported" },
    },
    {
      name: "ticket_algorithm_unsupported_empty",
      input: voteInput({ ...validVote, alg: "" }),
      now: APPROVAL_CLOCK,
      expected: { ok: false, reason: "ticket_algorithm_unsupported" },
    },
    {
      name: "ticket_algorithm_unsupported_null",
      input: voteInput({ ...validVote, alg: null }),
      now: APPROVAL_CLOCK,
      expected: { ok: false, reason: "ticket_algorithm_unsupported" },
    },
    {
      name: "ticket_algorithm_before_malformed_fields",
      input: voteInput({ ...validVote, alg: "rsa-2048", nonce: "" }),
      now: APPROVAL_CLOCK,
      expected: { ok: false, reason: "ticket_algorithm_unsupported" },
      note: "alg dispatch precedes required-field validation",
    },
    {
      name: "ticket_malformed_before_expired",
      input: voteInput({
        ...validVote,
        expiresAt: "not-a-date",
      }),
      now: APPROVAL_CLOCK,
      expected: { ok: false, reason: "ticket_malformed" },
    },
    {
      name: "ticket_expired_exact_boundary",
      input: voteInput(mintTicket({
        key: approverA,
        label: "vote-expired-boundary",
        expiresAt: APPROVAL_CLOCK,
        approvalId: APPROVAL_ID,
        includeApprovalId: true,
      })),
      now: APPROVAL_CLOCK,
      expected: { ok: false, reason: "ticket_expired" },
      note: "expiresAt <= now is expired",
    },
    {
      name: "ticket_future_timestamp_over_skew",
      input: voteInput(mintTicket({
        key: approverA,
        label: "vote-future",
        issuedAt: atOffset(5_001),
        approvalId: APPROVAL_ID,
        includeApprovalId: true,
      })),
      now: APPROVAL_CLOCK,
      expected: { ok: false, reason: "ticket_future_timestamp" },
    },
    {
      name: "ticket_future_timestamp_at_skew_boundary_allowed",
      input: voteInput(validBoundary),
      now: APPROVAL_CLOCK,
      expected: voteOk(validBoundary),
      note: "5000ms in the future is tolerated (strict > check)",
    },
    {
      name: "ticket_expired_before_action_mismatch",
      input: voteInput(
        mintTicket({
          key: approverA,
          label: "vote-expired-before-action",
          expiresAt: atOffset(-1),
          approvalId: APPROVAL_ID,
          includeApprovalId: true,
        }),
        { input: { command: "other" } },
      ),
      now: APPROVAL_CLOCK,
      expected: { ok: false, reason: "ticket_expired" },
    },
    {
      name: "ticket_action_mismatch_tool",
      input: voteInput(validVote, { tool: "fs_write" }),
      now: APPROVAL_CLOCK,
      expected: { ok: false, reason: "ticket_action_mismatch" },
    },
    {
      name: "ticket_action_mismatch_input",
      input: voteInput(validVote, { input: { command: "other" } }),
      now: APPROVAL_CLOCK,
      expected: { ok: false, reason: "ticket_action_mismatch" },
    },
    {
      name: "ticket_action_mismatch_before_approval_id",
      input: voteInput(validVote, { tool: "fs_write", approvalId: "appr_other" }),
      now: APPROVAL_CLOCK,
      expected: { ok: false, reason: "ticket_action_mismatch" },
    },
    {
      name: "ticket_approval_mismatch",
      input: voteInput(validVote, { approvalId: "appr_other" }),
      now: APPROVAL_CLOCK,
      expected: { ok: false, reason: "ticket_approval_mismatch" },
    },
    {
      name: "ticket_approval_mismatch_null_extension",
      input: voteInput({ ...validVote, approvalId: null }),
      now: APPROVAL_CLOCK,
      expected: { ok: false, reason: "ticket_approval_mismatch" },
    },
    {
      name: "ticket_approval_before_approver_mismatch",
      input: voteInput(validVote, {
        approvalId: "appr_other",
        approverId: approverB.approverId,
      }),
      now: APPROVAL_CLOCK,
      expected: { ok: false, reason: "ticket_approval_mismatch" },
    },
    {
      name: "ticket_approver_mismatch",
      input: voteInput(validVote, { approverId: approverB.approverId }),
      now: APPROVAL_CLOCK,
      expected: { ok: false, reason: "ticket_approver_mismatch" },
    },
    {
      name: "ticket_approver_mismatch_before_registration",
      input: voteInput(validVote, {
        approverId: "not-in-ring",
        ring: [ringEntry(approverA)],
      }),
      now: APPROVAL_CLOCK,
      expected: { ok: false, reason: "ticket_approver_mismatch" },
    },
    {
      name: "ticket_approver_not_registered",
      input: voteInput(
        mintTicket({
          key: approverB,
          label: "vote-not-registered",
          approvalId: APPROVAL_ID,
          includeApprovalId: true,
        }),
        { approverId: approverB.approverId, ring: [ringEntry(approverA)] },
      ),
      now: APPROVAL_CLOCK,
      expected: { ok: false, reason: "ticket_approver_not_registered" },
    },
    {
      name: "ticket_key_not_in_ring",
      input: voteInput(
        {
          ...mintTicket({
            key: approverA,
            label: "vote-key-not-in-ring",
            approvalId: APPROVAL_ID,
            includeApprovalId: true,
          }),
          approverKeyFingerprint: approverB.fingerprint,
        },
      ),
      now: APPROVAL_CLOCK,
      expected: { ok: false, reason: "ticket_key_not_in_ring" },
    },
    {
      name: "ticket_key_not_in_ring_before_signature_missing",
      input: voteInput({
        ...validVote,
        approverKeyFingerprint: approverB.fingerprint,
        signature: "",
      }),
      now: APPROVAL_CLOCK,
      expected: { ok: false, reason: "ticket_key_not_in_ring" },
      note: "ring fingerprint check precedes signature presence/shape",
    },
    {
      name: "ticket_signature_missing",
      input: voteInput({ ...validVote, signature: "" }),
      now: APPROVAL_CLOCK,
      expected: { ok: false, reason: "ticket_signature_missing" },
      note: "empty string reaches the dedicated missing reason",
    },
    {
      name: "ticket_signature_malformed_prefix",
      input: voteInput({ ...validVote, signature: "rsa:QUJD" }),
      now: APPROVAL_CLOCK,
      expected: { ok: false, reason: "ticket_signature_malformed" },
    },
    {
      name: "ticket_signature_malformed_empty_body",
      input: voteInput({ ...validVote, signature: "ed25519:" }),
      now: APPROVAL_CLOCK,
      expected: { ok: false, reason: "ticket_signature_malformed" },
    },
    {
      name: "ticket_signature_malformed_ignored_chars_only",
      input: voteInput({ ...validVote, signature: "ed25519:!!!!" }),
      now: APPROVAL_CLOCK,
      expected: { ok: false, reason: "ticket_signature_malformed" },
      note: "Node base64 decoding yields zero bytes for punctuation-only bodies",
    },
    {
      name: "ticket_signature_malformed_prefix_without_colon",
      input: voteInput({ ...validVote, signature: "ed25519" }),
      now: APPROVAL_CLOCK,
      expected: { ok: false, reason: "ticket_signature_malformed" },
    },
    {
      name: "ticket_signature_invalid_short_decodable",
      input: voteInput({ ...validVote, signature: "ed25519:AAAA" }),
      now: APPROVAL_CLOCK,
      expected: { ok: false, reason: "ticket_signature_invalid" },
      note: "non-empty decodable signature of wrong length is invalid, not malformed",
    },
    {
      name: "ticket_signature_invalid_wrong_key",
      input: voteInput(
        mintTicket({
          key: approverA,
          label: "vote-wrong-signer",
          signWith: approverB,
          approvalId: APPROVAL_ID,
          includeApprovalId: true,
        }),
      ),
      now: APPROVAL_CLOCK,
      expected: { ok: false, reason: "ticket_signature_invalid" },
      note: "claimed approver/fingerprint match, but the signature is from another key",
    },
    {
      name: "ticket_signature_invalid_tampered_nonce",
      input: voteInput({ ...validVote, nonce: nonceFor("tampered-nonce") }),
      now: APPROVAL_CLOCK,
      expected: { ok: false, reason: "ticket_signature_invalid" },
    },
  ];

  const voteReasonVocabulary: string[] = [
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
  ];

  return {
    schema: APPROVAL_CORPUS_SCHEMA,
    clock: APPROVAL_CLOCK,
    tool: APPROVAL_TOOL,
    input: APPROVAL_INPUT,
    approvalId: APPROVAL_ID,
    ticketVersion: "lokahi.s2.v1",
    ticketClockSkewMs: 5_000,
    keys: {
      approverA: keyRecord(approverA),
      approverB: keyRecord(approverB),
      agent: keyRecord(agent),
      untrusted: keyRecord(untrusted),
    },
    pem_cases: malformedPublicKeyCases,
    action_vectors: actionVectors,
    s2_cases: s2Cases,
    vote_cases: voteCases,
    vote_reason_vocabulary: voteReasonVocabulary,
  };
}
