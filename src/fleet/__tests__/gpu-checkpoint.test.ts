import { describe, expect, it } from "vitest";
import { receiptHash, verifyAttemptChain, type AttemptReceipt } from "../gpu-checkpoint.js";

function receipt(
  attempt: number,
  parent: string | null,
  resumedFrom: AttemptReceipt["resumed_from"],
  over: Partial<AttemptReceipt> = {},
): AttemptReceipt {
  const body: Omit<AttemptReceipt, "receipt_sha256"> = {
    schema: "dirgha.gpu.attempt-receipt/v1",
    run_id: "r1",
    attempt,
    box: `gpu-r1-a${attempt}`,
    gpu: "a100:1",
    status: attempt === 1 ? "interrupted" : "completed",
    exit_code: 42,
    started_at: "2026-12-31T00:00:00.000Z",
    ended_at: "2026-12-31T00:00:01.000Z",
    parent_receipt_sha256: parent,
    resumed_from: resumedFrom,
    resume_ack: resumedFrom ? { step: resumedFrom.step, loss: resumedFrom.loss } : null,
    first_step: attempt === 1 ? 1 : 3,
    first_loss: 9.5,
    last_step: attempt === 1 ? 2 : 4,
    last_loss: 9,
    checkpoints: attempt === 1
      ? [{ step: 2, loss: 9, file: "checkpoint-2.json", sha256: "sha256:" + "a".repeat(64) }]
      : [{ step: 4, loss: 9, file: "checkpoint-4.json", sha256: "sha256:" + "b".repeat(64) }],
    ...over,
  };
  return { ...body, receipt_sha256: receiptHash(body) };
}

describe("gpu checkpoint receipt chain", () => {
  it("verifies a resume chain that links to the pre-interrupt checkpoint with continuous steps and loss", () => {
    const first = receipt(1, null, null);
    const resumedFrom = { step: 2, loss: 9, checkpoint_sha256: first.checkpoints[0].sha256 };
    const second = receipt(2, first.receipt_sha256, resumedFrom);
    expect(verifyAttemptChain([first, second])).toMatchObject({ ok: true, attempts: 2, continuity: { steps: true, loss: true, links: true } });
    expect(verifyAttemptChain([first, second]).head).toBe(second.receipt_sha256);
  });

  it("rejects a tampered receipt, a broken checkpoint link and a step or loss discontinuity", () => {
    const first = receipt(1, null, null);
    const resumedFrom = { step: 2, loss: 9, checkpoint_sha256: first.checkpoints[0].sha256 };
    const tampered = { ...receipt(2, first.receipt_sha256, resumedFrom), last_loss: 8.5 };
    expect(verifyAttemptChain([first, tampered]).ok).toBe(false);
    const brokenLink = receipt(2, first.receipt_sha256, { ...resumedFrom, checkpoint_sha256: "sha256:" + "c".repeat(64) });
    expect(verifyAttemptChain([first, brokenLink]).continuity.links).toBe(false);
    const badParent = receipt(2, "sha256:" + "d".repeat(64), resumedFrom);
    expect(verifyAttemptChain([first, badParent]).continuity.links).toBe(false);
    const badAck = receipt(2, first.receipt_sha256, resumedFrom, { resume_ack: { step: 2, loss: 8 } });
    expect(verifyAttemptChain([first, badAck]).continuity.loss).toBe(false);
    const noAck = receipt(2, first.receipt_sha256, resumedFrom, { resume_ack: null });
    expect(verifyAttemptChain([first, noAck]).continuity.loss).toBe(false);
    const skipped = receipt(2, first.receipt_sha256, resumedFrom, { first_step: 5 });
    expect(verifyAttemptChain([first, skipped]).continuity.steps).toBe(false);
    const wrongStep = receipt(2, first.receipt_sha256, { ...resumedFrom, step: 1 });
    expect(verifyAttemptChain([first, wrongStep]).continuity.steps).toBe(false);
    const empty = verifyAttemptChain([]);
    expect(empty.ok).toBe(false);
  });

  it("fails closed when a resumed attempt hides its step bounds behind nulls", () => {
    const first = receipt(1, null, null);
    const resumedFrom = { step: 2, loss: 9, checkpoint_sha256: first.checkpoints[0].sha256 };
    const hiddenFirst = receipt(2, first.receipt_sha256, resumedFrom, { first_step: null });
    expect(verifyAttemptChain([first, hiddenFirst]).continuity.steps).toBe(false);
    const hiddenLast = receipt(2, first.receipt_sha256, resumedFrom, { last_step: null });
    expect(verifyAttemptChain([first, hiddenLast]).continuity.steps).toBe(false);
    const nullBoth = receipt(2, first.receipt_sha256, resumedFrom, { first_step: null, last_step: null });
    expect(verifyAttemptChain([first, nullBoth]).ok).toBe(false);
    const noProgress = receipt(2, first.receipt_sha256, resumedFrom, { first_step: null, last_step: 2, checkpoints: [] });
    expect(verifyAttemptChain([first, noProgress]).ok).toBe(true);
  });

  it("checks the resume against the linked checkpoint's own step and loss, not the attempt's last step", () => {
    const first = receipt(1, null, null, { last_step: 5, last_loss: 8, checkpoints: [{ step: 2, loss: 9, file: "checkpoint-2.json", sha256: "sha256:" + "a".repeat(64) }] });
    const claimedStep = receipt(2, first.receipt_sha256, { step: 5, loss: 8, checkpoint_sha256: first.checkpoints[0].sha256 }, { first_step: 6, last_step: 6, checkpoints: [] });
    expect(verifyAttemptChain([first, claimedStep]).continuity.steps).toBe(false);
    const claimedLoss = receipt(2, first.receipt_sha256, { step: 2, loss: 8, checkpoint_sha256: first.checkpoints[0].sha256 }, { resume_ack: { step: 2, loss: 8 } });
    expect(verifyAttemptChain([first, claimedLoss]).continuity.loss).toBe(false);
  });

  it("rejects a chain that mixes runs or resumes a completed attempt", () => {
    const first = receipt(1, null, null);
    const resumedFrom = { step: 2, loss: 9, checkpoint_sha256: first.checkpoints[0].sha256 };
    const otherRun = receipt(2, first.receipt_sha256, resumedFrom, { run_id: "r2" });
    expect(verifyAttemptChain([first, otherRun]).continuity.links).toBe(false);
    const completed = receipt(1, null, null, { status: "completed" });
    const afterDone = receipt(2, completed.receipt_sha256, resumedFrom);
    expect(verifyAttemptChain([completed, afterDone]).continuity.links).toBe(false);
  });

  it("accepts a failed attempt that recorded no progress as a chain link without claims", () => {
    const first = receipt(1, null, null);
    const failed = receipt(2, first.receipt_sha256, null, {
      status: "failed",
      resume_ack: null,
      first_step: null,
      first_loss: null,
      last_step: null,
      last_loss: null,
      checkpoints: [],
    });
    expect(verifyAttemptChain([first, failed])).toMatchObject({ ok: true, continuity: { steps: true, loss: true, links: true } });
    const third = receipt(3, failed.receipt_sha256, { step: 2, loss: 9, checkpoint_sha256: first.checkpoints[0].sha256 });
    expect(verifyAttemptChain([first, failed, third])).toMatchObject({ ok: true, attempts: 3, continuity: { steps: true, loss: true, links: true } });
    const claiming = receipt(2, first.receipt_sha256, null, { status: "failed", resume_ack: null });
    expect(verifyAttemptChain([first, claiming]).ok).toBe(false);
  });

  it("accepts a resume whose last step is below the prior attempt's uncheckpointed tail", () => {
    const first = receipt(1, null, null, { last_step: 14, last_loss: 9 });
    const resumedFrom = { step: 2, loss: 9, checkpoint_sha256: first.checkpoints[0].sha256 };
    const second = receipt(2, first.receipt_sha256, resumedFrom, { first_step: 3, last_step: 12, checkpoints: [{ step: 4, loss: 9, file: "checkpoint-4.json", sha256: "sha256:" + "b".repeat(64) }] });
    expect(verifyAttemptChain([first, second])).toMatchObject({ ok: true, continuity: { steps: true, loss: true, links: true } });
  });

  it("rejects checkpoints outside the recorded step bounds and unknown receipt fields", () => {
    const first = receipt(1, null, null);
    const resumedFrom = { step: 2, loss: 9, checkpoint_sha256: first.checkpoints[0].sha256 };
    const earlyCkpt = receipt(2, first.receipt_sha256, resumedFrom, { first_step: 3, last_step: 6, checkpoints: [{ step: 2, loss: 9, file: "checkpoint-2.json", sha256: "sha256:" + "b".repeat(64) }] });
    expect(verifyAttemptChain([first, earlyCkpt]).continuity.steps).toBe(false);
    const pastLast = receipt(2, first.receipt_sha256, resumedFrom, { first_step: 3, last_step: 3, checkpoints: [{ step: 4, loss: 9, file: "checkpoint-4.json", sha256: "sha256:" + "b".repeat(64) }] });
    expect(verifyAttemptChain([first, pastLast]).continuity.steps).toBe(false);
    const firstCkptBeforeFirstStep = receipt(1, null, null, { first_step: 5, last_step: 6, checkpoints: [{ step: 3, loss: 9, file: "checkpoint-3.json", sha256: "sha256:" + "a".repeat(64) }] });
    expect(verifyAttemptChain([firstCkptBeforeFirstStep]).continuity.steps).toBe(false);
    const lastBeforeFirst = receipt(1, null, null, { first_step: 5, last_step: 4, checkpoints: [] });
    expect(verifyAttemptChain([lastBeforeFirst]).continuity.steps).toBe(false);
    const badSchema = receipt(1, null, null, { schema: "dirgha.gpu.attempt-receipt/v0" as AttemptReceipt["schema"] });
    expect(verifyAttemptChain([badSchema]).ok).toBe(false);
    const badStatus = receipt(1, null, null, { status: "unknown" as AttemptReceipt["status"] });
    expect(verifyAttemptChain([badStatus]).ok).toBe(false);
  });
});
