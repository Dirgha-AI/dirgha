/**
 * fleet/gpu-checkpoint.ts — the attempt receipt chain for checkpointed GPU runs.
 *
 * Every attempt (one box, one lease) writes a receipt that records the
 * checkpoints it produced and links to the previous attempt. A resumed attempt
 * names the pre-interrupt checkpoint it restored from and the workload's
 * restored-state acknowledgement, so the chain proves the resume linked to the
 * right checkpoint hash with no step or loss discontinuity.
 */

import { createHash } from "node:crypto";
import { canonicalizeJcs } from "../safety/lokahi-crypto.js";

export const GPU_ATTEMPT_RECEIPT_SCHEMA = "dirgha.gpu.attempt-receipt/v1";

export interface CheckpointRecord {
  step: number;
  loss: number;
  file: string;
  sha256: string;
}

export interface AttemptReceipt {
  schema: typeof GPU_ATTEMPT_RECEIPT_SCHEMA;
  run_id: string;
  attempt: number;
  box: string;
  gpu: string;
  status: "completed" | "interrupted" | "failed";
  exit_code: number | null;
  started_at: string;
  ended_at: string;
  parent_receipt_sha256: string | null;
  resumed_from: { step: number; loss: number; checkpoint_sha256: string } | null;
  /** What the workload reported after restoring the checkpoint (its restored-loss test). */
  resume_ack: { step: number; loss: number } | null;
  first_step: number | null;
  first_loss: number | null;
  last_step: number | null;
  last_loss: number | null;
  checkpoints: CheckpointRecord[];
  receipt_sha256: string;
}

export function receiptHash(receipt: Omit<AttemptReceipt, "receipt_sha256">): string {
  return `sha256:${createHash("sha256").update(canonicalizeJcs(receipt)).digest("hex")}`;
}

export function hashBytes(bytes: Buffer): string {
  return `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
}

export interface ChainVerification {
  ok: boolean;
  errors: string[];
  attempts: number;
  head: string | null;
  continuity: { steps: boolean; loss: boolean; links: boolean };
}

/** Verify a run's attempt receipt chain end to end, including resume continuity. */
export function verifyAttemptChain(receipts: AttemptReceipt[]): ChainVerification {
  const errors: string[] = [];
  let links = true;
  let steps = true;
  let loss = true;
  if (receipts.length === 0) return { ok: false, errors: ["empty receipt chain"], attempts: 0, head: null, continuity: { steps: false, loss: false, links: false } };
  let prior: AttemptReceipt | null = null;
  for (let i = 0; i < receipts.length; i++) {
    const r = receipts[i];
    const { receipt_sha256, ...body } = r;
    if (receiptHash(body) !== receipt_sha256) errors.push(`attempt ${r.attempt}: receipt hash mismatch`);
    if (r.attempt !== i + 1) errors.push(`attempt ${r.attempt}: expected attempt ${i + 1}`);
    if (prior === null) {
      if (r.parent_receipt_sha256 !== null) { links = false; errors.push("first attempt must not have a parent receipt"); }
      if (r.resumed_from !== null) { links = false; errors.push("first attempt must not resume from a checkpoint"); }
    } else {
      if (r.parent_receipt_sha256 !== prior.receipt_sha256) { links = false; errors.push(`attempt ${r.attempt}: parent receipt does not link to attempt ${prior.attempt}`); }
      const last = prior.checkpoints.length > 0 ? prior.checkpoints[prior.checkpoints.length - 1] : null;
      if (!r.resumed_from) {
        links = false; steps = false; loss = false;
        errors.push(`attempt ${r.attempt}: missing resumed_from`);
      } else {
        if (!last || r.resumed_from.checkpoint_sha256 !== last.sha256) { links = false; errors.push(`attempt ${r.attempt}: resume does not link to the pre-interrupt checkpoint hash`); }
        if (r.resumed_from.step !== prior.last_step) { steps = false; errors.push(`attempt ${r.attempt}: resumed step ${r.resumed_from.step} != pre-interrupt step ${String(prior.last_step)}`); }
        if (r.resumed_from.loss !== prior.last_loss) { loss = false; errors.push(`attempt ${r.attempt}: resumed loss ${r.resumed_from.loss} != pre-interrupt loss ${String(prior.last_loss)}`); }
        if (!r.resume_ack) {
          loss = false; errors.push(`attempt ${r.attempt}: workload did not acknowledge the restored checkpoint`);
        } else {
          if (r.resume_ack.step !== prior.last_step) { steps = false; errors.push(`attempt ${r.attempt}: workload restored step ${r.resume_ack.step} != pre-interrupt step ${String(prior.last_step)}`); }
          if (r.resume_ack.loss !== prior.last_loss) { loss = false; errors.push(`attempt ${r.attempt}: restored loss ${r.resume_ack.loss} != pre-interrupt loss ${String(prior.last_loss)}`); }
        }
        if (prior.last_step !== null && r.first_step !== null && r.first_step !== prior.last_step + 1) {
          steps = false; errors.push(`attempt ${r.attempt}: first step ${r.first_step} does not continue at ${prior.last_step + 1}`);
        }
      }
    }
    if (r.checkpoints.length > 0) {
      for (let j = 1; j < r.checkpoints.length; j++) {
        if (r.checkpoints[j].step <= r.checkpoints[j - 1].step) { steps = false; errors.push(`attempt ${r.attempt}: checkpoint steps are not increasing`); }
      }
      const lastCkpt = r.checkpoints[r.checkpoints.length - 1];
      if (r.last_step !== null && lastCkpt.step > r.last_step) { steps = false; errors.push(`attempt ${r.attempt}: checkpoint past the last recorded step`); }
    }
    if (prior && prior.last_step !== null && r.last_step !== null && r.last_step < prior.last_step) {
      steps = false; errors.push(`attempt ${r.attempt}: step went backwards`);
    }
    prior = r;
  }
  return { ok: errors.length === 0, errors, attempts: receipts.length, head: receipts[receipts.length - 1]?.receipt_sha256 ?? null, continuity: { steps, loss, links } };
}
