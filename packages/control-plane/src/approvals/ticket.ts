/**
 * S2 approval-ticket verification for control-plane quorum votes.
 *
 * A quorum vote may carry the same `lokahi.s2.v1` Ed25519 ticket the local
 * approval store verifies (`src/safety/lokahi-conformance.ts`,
 * `verifyUnifiedApproval` in `src/safety/approval-contract.ts`). The signed
 * bytes are the RFC 8785 canonical form of the ticket with `signature`
 * removed; the signature is `ed25519:<base64>` over those bytes and the key is
 * identified by `approverKeyFingerprint` (SHA-256 of the SPKI DER public key).
 * The ring is the local store's registration shape: `{ approverId,
 * publicKeyPem }`.
 *
 * Fail-closed rules, each a stable `VoteTicketReason`:
 *  - no ring, a duplicate ring id, or an unparseable ring key refuses;
 *  - a missing/unsigned/malformed ticket refuses;
 *  - unknown or reserved signature algorithms refuse (never an Ed25519 fallback);
 *  - expired or future-dated tickets refuse;
 *  - the ticket's tool + S2 action hash must equal this approval's action;
 *  - a ticket carrying the control-plane `approvalId` extension must name this
 *    approval, and the ticket approver must be the identity casting the vote;
 *  - the approver must be registered and the ticket fingerprint must be that
 *    registered key's fingerprint;
 *  - the Ed25519 signature must verify against only that registered key.
 *
 * Cross-approval replay is refused by the durable nonce ledger in
 * `approval_votes` (a nonce can count in exactly one vote); within one
 * approval the duplicate-approver rule already refuses a second vote.
 */

import { createPublicKey, verify as cryptoVerify } from "node:crypto";
import type { ApprovalApproverKey } from "../config.ts";
import { canonicalizeJcs, resolveSignatureAlg, sha256Hex } from "../lib/crypto.ts";

export const S2_TICKET_VERSION = "lokahi.s2.v1" as const;
/** Future-dated tickets tolerated for clock skew; matches the local S2 verifier. */
export const TICKET_CLOCK_SKEW_MS = 5_000;

/**
 * The S2 approval ticket. `approvalId` is a control-plane extension: when a
 * minter includes it, the signature covers it and verification binds the
 * ticket to that exact approval record.
 */
export interface S2ApprovalTicket {
  ticketVersion: "lokahi.s2.v1";
  nonce: string;
  tool: string;
  actionHash: string;
  approverId: string;
  approverKeyFingerprint: string;
  issuedAt: string;
  expiresAt: string;
  signature_algorithm: "RFC8785-Ed25519";
  /** Signature algorithm identifier, inside the signed bytes. Absent on legacy tickets. */
  alg?: string;
  signature: string;
  approvalId?: string;
}

/** Stable refusal reasons; the API returns one as `details.reason`. */
export type VoteTicketReason =
  | "approver_ring_not_configured"
  | "approver_ring_invalid"
  | "ticket_missing"
  | "ticket_malformed"
  | "ticket_algorithm_unsupported"
  | "ticket_algorithm_unimplemented"
  | "ticket_expired"
  | "ticket_future_timestamp"
  | "ticket_action_mismatch"
  | "ticket_approval_mismatch"
  | "ticket_approver_mismatch"
  | "ticket_approver_not_registered"
  | "ticket_signature_missing"
  | "ticket_signature_malformed"
  | "ticket_key_not_in_ring"
  | "ticket_signature_invalid"
  | "ticket_replayed";

export interface VerifiedVoteTicket {
  ok: true;
  approverId: string;
  approverKeyFingerprint: string;
  nonce: string;
  ticketVersion: string;
}

export type VoteTicketVerification = VerifiedVoteTicket | { ok: false; reason: VoteTicketReason };

function refuse(reason: VoteTicketReason): VoteTicketVerification {
  return { ok: false, reason };
}

/** The exact S2 action digest: SHA-256 over JCS of `{tool, input}`. */
export function s2ActionHash(tool: string, input: unknown): string {
  return sha256Hex(canonicalizeJcs({ tool, input: input ?? {} }));
}

function fingerprintOfPem(publicKeyPem: string): string | null {
  try {
    const der = createPublicKey(publicKeyPem).export({ type: "spki", format: "der" });
    return sha256Hex(Buffer.from(der));
  } catch {
    return null;
  }
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

export interface VerifyVoteTicketInput {
  ticket: S2ApprovalTicket | null | undefined;
  ring: readonly ApprovalApproverKey[] | null | undefined;
  approvalId: string;
  tool: string;
  /** The approval's action input, parsed from the record. */
  input: unknown;
  /** Identity casting the vote; the ticket must belong to it. */
  approverId: string;
  now: Date;
}

/**
 * Verify one quorum vote ticket against the approver ring. Pure: replay is
 * refused by the caller's durable nonce check, because it needs the database.
 */
export function verifyVoteTicket(input: VerifyVoteTicketInput): VoteTicketVerification {
  const ring = input.ring ?? [];
  if (ring.length === 0) return refuse("approver_ring_not_configured");

  const registry = new Map<string, string>();
  for (const entry of ring) {
    if (!entry || !isNonEmptyString(entry.approverId) || !isNonEmptyString(entry.publicKeyPem)) {
      return refuse("approver_ring_invalid");
    }
    if (registry.has(entry.approverId)) return refuse("approver_ring_invalid");
    if (fingerprintOfPem(entry.publicKeyPem) === null) return refuse("approver_ring_invalid");
    registry.set(entry.approverId, entry.publicKeyPem);
  }

  const ticket = input.ticket;
  if (!ticket || typeof ticket !== "object") return refuse("ticket_missing");
  if (ticket.ticketVersion !== S2_TICKET_VERSION) return refuse("ticket_malformed");

  const alg = resolveSignatureAlg(ticket.alg);
  if (!alg.ok) {
    return refuse(
      alg.reason.startsWith("signature_alg_unimplemented")
        ? "ticket_algorithm_unimplemented"
        : "ticket_algorithm_unsupported",
    );
  }

  if (
    !isNonEmptyString(ticket.nonce) ||
    !isNonEmptyString(ticket.tool) ||
    !isNonEmptyString(ticket.actionHash) ||
    !isNonEmptyString(ticket.approverId) ||
    !isNonEmptyString(ticket.approverKeyFingerprint) ||
    !isNonEmptyString(ticket.issuedAt) ||
    !isNonEmptyString(ticket.expiresAt) ||
    typeof ticket.signature !== "string"
  ) {
    return refuse("ticket_malformed");
  }

  const issuedMs = Date.parse(ticket.issuedAt);
  const expiresMs = Date.parse(ticket.expiresAt);
  if (!Number.isFinite(issuedMs) || !Number.isFinite(expiresMs)) return refuse("ticket_malformed");
  if (expiresMs <= input.now.getTime()) return refuse("ticket_expired");
  if (issuedMs > input.now.getTime() + TICKET_CLOCK_SKEW_MS) return refuse("ticket_future_timestamp");

  if (ticket.tool !== input.tool || ticket.actionHash !== s2ActionHash(input.tool, input.input)) {
    return refuse("ticket_action_mismatch");
  }
  // The extension is optional for compatibility with tickets minted by the
  // local S2 issuer; when present it is signed and must name this record.
  if (ticket.approvalId !== undefined && ticket.approvalId !== input.approvalId) {
    return refuse("ticket_approval_mismatch");
  }
  if (ticket.approverId !== input.approverId) return refuse("ticket_approver_mismatch");

  const registeredPem = registry.get(ticket.approverId);
  if (!registeredPem) return refuse("ticket_approver_not_registered");
  const registeredFingerprint = fingerprintOfPem(registeredPem);
  if (registeredFingerprint === null) return refuse("approver_ring_invalid");
  if (ticket.approverKeyFingerprint !== registeredFingerprint) return refuse("ticket_key_not_in_ring");

  if (ticket.signature.length === 0) return refuse("ticket_signature_missing");
  if (!ticket.signature.startsWith("ed25519:")) return refuse("ticket_signature_malformed");
  const signatureBytes = Buffer.from(ticket.signature.slice("ed25519:".length), "base64");
  if (signatureBytes.length === 0) return refuse("ticket_signature_malformed");

  const unsigned: Record<string, unknown> = { ...ticket };
  delete unsigned.signature;
  let valid = false;
  try {
    valid = cryptoVerify(
      null,
      Buffer.from(canonicalizeJcs(unsigned), "utf8"),
      createPublicKey(registeredPem),
      signatureBytes,
    );
  } catch {
    valid = false;
  }
  if (!valid) return refuse("ticket_signature_invalid");

  return {
    ok: true,
    approverId: ticket.approverId,
    approverKeyFingerprint: ticket.approverKeyFingerprint,
    nonce: ticket.nonce,
    ticketVersion: ticket.ticketVersion,
  };
}
