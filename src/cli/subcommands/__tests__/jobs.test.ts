/**
 * In-process CLI tests for `dirgha jobs` (post, list, show, bid, accept,
 * fund, deliver, verify, pay, dispute) plus the receipt verify/export path.
 * Offline: the local simulated adapter is file-backed under a temp dir.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { jobsSubcommand } from "../jobs.js";
import { walletSubcommand } from "../wallet.js";
import { receiptsSubcommand } from "../receipts.js";
import { readStoredZip } from "../../../jobs/index.js";

const vectors = JSON.parse(
  readFileSync(new URL("../../../jobs/vectors/job-v1-vectors.json", import.meta.url), "utf8"),
) as { valid_job: Record<string, any> };

let tempDir = "";
let statePath = "";
let keyDir = "";
let savedEnv: Record<string, string | undefined> = {};

function setEnv(name: string, value: string | undefined): void {
  if (!(name in savedEnv)) savedEnv[name] = process.env[name];
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

beforeEach(() => {
  savedEnv = {};
  tempDir = mkdtempSync(join(tmpdir(), "dirgha-jobs-cli-"));
  statePath = join(tempDir, "jobs-state.json");
  keyDir = join(tempDir, "keys");
  setEnv("DIRGHA_JOBS_STATE", statePath);
  setEnv("DIRGHA_JOBS_KEY_DIR", keyDir);
  setEnv("DIRGHA_JOBS_MOCK_RAIL", undefined);
  setEnv("DIRGHA_ABUNDANCE_URL", undefined);
  setEnv("DIRGHA_ACTOR", undefined);
});

afterEach(() => {
  for (const [name, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  vi.restoreAllMocks();
  rmSync(tempDir, { recursive: true, force: true });
});

async function run(
  subcommand: typeof jobsSubcommand,
  argv: string[],
): Promise<{ code: number; out: string; err: string; env?: any }> {
  const out: string[] = [];
  const err: string[] = [];
  const so = vi.spyOn(process.stdout, "write").mockImplementation((chunk: unknown) => {
    out.push(String(chunk));
    return true;
  });
  const se = vi.spyOn(process.stderr, "write").mockImplementation((chunk: unknown) => {
    err.push(String(chunk));
    return true;
  });
  let code: number;
  try {
    code = await subcommand.run(argv, { cwd: tempDir });
  } finally {
    so.mockRestore();
    se.mockRestore();
  }
  const text = out.join("");
  let env: any;
  if (argv.includes("--json")) {
    env = JSON.parse(text);
  }
  return { code, out: text, err: err.join(""), env };
}

function writeDraft(overrides: Record<string, unknown> = {}): string {
  const draft = JSON.parse(JSON.stringify(vectors.valid_job)) as Record<string, any>;
  Object.assign(draft, overrides);
  const path = join(tempDir, "draft.json");
  writeFileSync(path, JSON.stringify(draft, null, 2), "utf8");
  return path;
}

function writeSmallDraft(): string {
  const draft = JSON.parse(JSON.stringify(vectors.valid_job)) as Record<string, any>;
  draft.job_id = "job_small_0001";
  draft.worker_constraints.max_price.amount_minor = "40000";
  draft.milestones[0].amount.amount_minor = "30000";
  draft.milestones[1].amount.amount_minor = "10000";
  const path = join(tempDir, "small-draft.json");
  writeFileSync(path, JSON.stringify(draft, null, 2), "utf8");
  return path;
}

async function postAndPublish(draftPath: string): Promise<string> {
  const posted = await run(jobsSubcommand, [
    "post",
    draftPath,
    "--publish",
    "--yes",
    "--json",
  ]);
  expect(posted.code, JSON.stringify(posted.env)).toBe(0);
  return posted.env.data.job_id as string;
}

async function bidAndAccept(jobId: string, amount: string): Promise<string> {
  const bid = await run(jobsSubcommand, [
    "bid",
    jobId,
    "--price",
    amount,
    "--currency",
    "usd_cents",
    "--worker",
    "principal_worker_01",
    "--party",
    "agent",
    "--capability",
    "digital.research",
    "--jurisdiction",
    "NL",
    "--json",
  ]);
  expect(bid.code, JSON.stringify(bid.env)).toBe(0);
  const bidId = bid.env.data.bid.bid_id as string;
  const accepted = await run(jobsSubcommand, [
    "accept",
    jobId,
    "--bid",
    bidId,
    "--yes",
    "--json",
  ]);
  expect(accepted.code, JSON.stringify(accepted.env)).toBe(0);
  return bidId;
}

describe("dirgha jobs CLI", () => {
  it("shows inert help and rejects usage errors", async () => {
    const help = await run(jobsSubcommand, ["--help"]);
    expect(help.code).toBe(0);
    expect(help.out).toContain("Usage: dirgha jobs");
    expect((await run(jobsSubcommand, ["unknown", "--json"])).code).toBe(2);
    expect((await run(jobsSubcommand, ["post", "--json"])).code).toBe(2);
    expect((await run(jobsSubcommand, ["show", "--json"])).code).toBe(2);
    expect((await run(jobsSubcommand, ["bid", "job_x", "--json"])).code).toBe(2);
    expect((await run(jobsSubcommand, ["accept", "job_x", "--json"])).code).toBe(2);
    const fundGate = await run(jobsSubcommand, ["fund", "job_x", "--json"]);
    expect(fundGate.code).toBe(3);
    expect(fundGate.env.error.code).toBe("APPROVAL_REQUIRED");
    expect((await run(jobsSubcommand, ["fund", "job_x", "--yes", "--json"])).code).toBe(1);
    expect((await run(jobsSubcommand, ["deliver", "job_x", "--json"])).code).toBe(2);
    expect((await run(jobsSubcommand, ["verify", "job_x", "--json"])).code).toBe(2);
    expect((await run(jobsSubcommand, ["pay", "job_x", "--json"])).code).toBe(2);
    expect((await run(jobsSubcommand, ["dispute", "job_x", "--json"])).code).toBe(2);
  });

  it("validates a draft without publishing or writing state", async () => {
    const draftPath = writeDraft();
    const preview = await run(jobsSubcommand, ["post", draftPath, "--json"]);
    expect(preview.code).toBe(0);
    expect(preview.env).toMatchObject({
      ok: true,
      data: {
        valid: true,
        published: false,
        dry_run: false,
        simulated: true,
        backend: "mock",
      },
    });
    expect(preview.env.data.draft_digest).toMatch(/^sha256:[a-f0-9]{64}$/);
    expect(preview.env.data.warnings).toEqual([]);
    expect(existsSync(statePath)).toBe(false);

    const human = await run(jobsSubcommand, ["post", draftPath]);
    expect(human.code).toBe(0);
    expect(human.out).toContain("Draft only; pass --publish --yes to publish.");
    expect(human.out).toContain("Backend: local simulated service");
  });

  it("rejects an invalid draft with a named error", async () => {
    const draftPath = writeDraft({ extra: true });
    const result = await run(jobsSubcommand, ["post", draftPath, "--json"]);
    expect(result.code).toBe(1);
    expect(result.env.ok).toBe(false);
    expect(result.env.error.code).toBe("INVALID_ARGUMENT");
    expect(result.env.error.message).toContain("unknown_field:extra");
  });

  it("requires --yes to publish and supports --dry-run", async () => {
    const draftPath = writeDraft();
    const noYes = await run(jobsSubcommand, ["post", draftPath, "--publish", "--json"]);
    expect(noYes.code).toBe(3);
    expect(noYes.env).toMatchObject({
      ok: false,
      error: { code: "APPROVAL_REQUIRED" },
    });
    const dry = await run(jobsSubcommand, [
      "post",
      draftPath,
      "--publish",
      "--yes",
      "--dry-run",
      "--json",
    ]);
    expect(dry.code).toBe(0);
    expect(dry.env.data).toMatchObject({ dry_run: true, published: false });
    expect(existsSync(statePath)).toBe(false);
  });

  it("runs the full post → bid → accept → approval → fund → deliver → verify → pay flow", async () => {
    const draftPath = writeDraft();
    const jobId = await postAndPublish(draftPath);
    expect(jobId).toBe(vectors.valid_job.job_id);

    const list = await run(jobsSubcommand, ["list", "--json"]);
    expect(list.code).toBe(0);
    expect(list.env.data.count).toBe(1);
    expect(list.env.data.jobs[0].job_state).toBe("published");

    const bid = await run(jobsSubcommand, [
      "bid",
      jobId,
      "--price",
      "1000.00",
      "--currency",
      "usd_cents",
      "--worker",
      "principal_worker_01",
      "--party",
      "agent",
      "--capability",
      "digital.research",
      "--jurisdiction",
      "NL",
      "--json",
    ]);
    expect(bid.code).toBe(0);
    expect(bid.env.data.bid).toMatchObject({
      status: "submitted",
      amount: { amount_minor: "100000", currency: "usd_cents" },
    });
    const bidId = bid.env.data.bid.bid_id as string;

    const acceptNoYes = await run(jobsSubcommand, [
      "accept",
      jobId,
      "--bid",
      bidId,
      "--json",
    ]);
    expect(acceptNoYes.code).toBe(3);
    const accepted = await run(jobsSubcommand, [
      "accept",
      jobId,
      "--bid",
      bidId,
      "--yes",
      "--json",
    ]);
    expect(accepted.code).toBe(0);
    expect(accepted.env.data).toMatchObject({
      accepted: true,
      funding_required: true,
      job_state: "accepted",
      funds_state: "unfunded",
    });

    const fundNoYes = await run(jobsSubcommand, ["fund", jobId, "--json"]);
    expect(fundNoYes.code).toBe(3);
    const funded = await run(jobsSubcommand, ["fund", jobId, "--yes", "--json"]);
    expect(funded.code).toBe(3);
    expect(funded.env.data).toMatchObject({
      job_state: "funding_pending",
      funds_state: "funding_pending",
      operation_status: "pending",
    });
    const approvalId = funded.env.data.approval.approval_id as string;

    const approved = await run(walletSubcommand, [
      "approvals",
      "--approve",
      approvalId,
      "--approver",
      "principal_approver_01",
      "--json",
    ]);
    expect(approved.code, JSON.stringify(approved.env)).toBe(0);
    expect(approved.env.data.applied).toBe(true);
    expect(approved.env.data.job).toMatchObject({
      job_state: "active",
      funds_state: "reserved",
      operation_status: "completed",
    });

    const artifactPath = join(tempDir, "result.txt");
    writeFileSync(artifactPath, "deliverable contents\n", "utf8");
    const delivered = await run(jobsSubcommand, [
      "deliver",
      jobId,
      "--milestone",
      "ms_1",
      "--artifact",
      artifactPath,
      "--json",
    ]);
    expect(delivered.code, JSON.stringify(delivered.env)).toBe(0);
    expect(delivered.env.data.job_state).toBe("milestone_submitted");
    expect(delivered.env.data.execution_receipt.kind).toBe("job.execution");
    expect(delivered.env.data.execution_receipt_digest).toMatch(/^sha256:[a-f0-9]{64}$/);
    expect(delivered.env.data.artifact.files).toBe(1);

    const verified = await run(jobsSubcommand, [
      "verify",
      jobId,
      "--milestone",
      "ms_1",
      "--decision",
      "accepted",
      "--reason",
      "matches the agreed scope",
      "--json",
    ]);
    expect(verified.code, JSON.stringify(verified.env)).toBe(0);
    expect(verified.env.data.job_state).toBe("review");
    expect(verified.env.data.verification_receipt.kind).toBe("job.verification");

    const payNoYes = await run(jobsSubcommand, [
      "pay",
      jobId,
      "--milestone",
      "ms_1",
      "--json",
    ]);
    expect(payNoYes.code).toBe(3);
    const paidFirst = await run(jobsSubcommand, [
      "pay",
      jobId,
      "--milestone",
      "ms_1",
      "--yes",
      "--json",
    ]);
    expect(paidFirst.code, JSON.stringify(paidFirst.env)).toBe(0);
    expect(paidFirst.env.data).toMatchObject({
      milestone_paid: true,
      paid: false,
      payment_status: "unpaid",
      funds_state: "reserved",
      external_state: "simulated_confirmed",
    });
    expect(paidFirst.env.data.payment_receipt).toMatchObject({
      kind: "payment.release",
      rail_state: "simulated_confirmed",
      simulated: true,
    });
    expect(paidFirst.env.data.payment_receipt.receipt_digest).not.toBe(
      delivered.env.data.execution_receipt_digest,
    );

    const delivered2 = await run(jobsSubcommand, [
      "deliver",
      jobId,
      "--milestone",
      "ms_2",
      "--artifact",
      artifactPath,
      "--json",
    ]);
    expect(delivered2.code, JSON.stringify(delivered2.env)).toBe(0);
    const verified2 = await run(jobsSubcommand, [
      "verify",
      jobId,
      "--milestone",
      "ms_2",
      "--decision",
      "accepted",
      "--json",
    ]);
    expect(verified2.code, JSON.stringify(verified2.env)).toBe(0);
    const paidSecond = await run(jobsSubcommand, [
      "pay",
      jobId,
      "--milestone",
      "ms_2",
      "--yes",
      "--json",
    ]);
    expect(paidSecond.code, JSON.stringify(paidSecond.env)).toBe(0);
    expect(paidSecond.env.data).toMatchObject({
      milestone_paid: true,
      paid: true,
      payment_status: "paid",
      job_state: "completed",
      funds_state: "released",
      execution_state: "completed",
    });

    const shown = await run(jobsSubcommand, ["show", jobId, "--receipts", "--json"]);
    expect(shown.code).toBe(0);
    expect(shown.env.data.job_state).toBe("completed");
    expect(Array.isArray(shown.env.data.receipts)).toBe(true);
    const kinds = shown.env.data.receipts.map((receipt: any) => receipt.kind);
    expect(kinds).toContain("order");
    expect(kinds.filter((kind: string) => kind === "execution")).toHaveLength(2);
    expect(kinds.filter((kind: string) => kind === "verification")).toHaveLength(2);
    expect(kinds.filter((kind: string) => kind === "payment")).toHaveLength(2);
    expect(kinds).toContain("spend");

    const balance = await run(walletSubcommand, ["balance", "--json"]);
    expect(balance.code).toBe(0);
    expect(balance.env.data).toMatchObject({
      available_minor: "400000",
      reserved_minor: "0",
      pending_minor: "0",
      simulated: true,
    });

    const receiptsList = await run(receiptsSubcommand, [
      "list",
      "--job",
      jobId,
      "--json",
    ]);
    expect(receiptsList.code).toBe(0);
    expect(receiptsList.env.data.receipts.length).toBeGreaterThan(5);

    const exportPath = join(tempDir, "bundle.zip");
    const exported = await run(receiptsSubcommand, [
      "export",
      jobId,
      "--out",
      exportPath,
      "--json",
    ]);
    expect(exported.code, JSON.stringify(exported.env)).toBe(0);
    expect(existsSync(exportPath)).toBe(true);
    const entries = readStoredZip(readFileSync(exportPath));
    expect(entries.map((entry) => entry.path)).toEqual([
      "job.json",
      "public-view.json",
      "receipts.json",
      "manifest.json",
    ]);
    const manifest = JSON.parse(
      entries.find((entry) => entry.path === "manifest.json")!.data.toString("utf8"),
    );
    expect(manifest.keys_included).toBe(false);
    expect(manifest.private_inputs_included).toBe(false);
    expect(manifest.public_view_included).toBe(true);

    const receiptPath = join(tempDir, "execution-receipt.json");
    writeFileSync(
      receiptPath,
      JSON.stringify(delivered.env.data.execution_receipt),
      "utf8",
    );
    const keyRecord = JSON.parse(
      readFileSync(join(keyDir, "signing-key.json"), "utf8"),
    ) as { public_key: string };
    const pem = `-----BEGIN PUBLIC KEY-----\n${keyRecord.public_key.match(/.{1,64}/g)!.join("\n")}\n-----END PUBLIC KEY-----\n`;
    const pemPath = join(tempDir, "public.pem");
    writeFileSync(pemPath, pem, "utf8");
    const verifiedReceipt = await run(receiptsSubcommand, [
      "verify",
      "--in",
      receiptPath,
      "--key",
      pemPath,
      "--json",
    ]);
    expect(verifiedReceipt.code, JSON.stringify(verifiedReceipt.env)).toBe(0);
    expect(verifiedReceipt.env).toMatchObject({
      ok: true,
      state: "verified",
      kind: "job.execution",
      kind_known: true,
    });
    expect(verifiedReceipt.env.kind_summary.kind).toBe("job.execution");

    const tampered = JSON.parse(JSON.stringify(delivered.env.data.execution_receipt));
    tampered.payload.artifact_digest = `sha256:${"0".repeat(64)}`;
    const tamperedPath = join(tempDir, "tampered-receipt.json");
    writeFileSync(tamperedPath, JSON.stringify(tampered), "utf8");
    const failedReceipt = await run(receiptsSubcommand, [
      "verify",
      "--in",
      tamperedPath,
      "--key",
      pemPath,
      "--json",
    ]);
    expect(failedReceipt.code).toBe(1);
    expect(failedReceipt.env).toMatchObject({ ok: false, state: "failed" });
  });

  it("reports pending rail release as not paid (exit 3)", async () => {
    const draftPath = writeSmallDraft();
    const jobId = await postAndPublish(draftPath);
    await bidAndAccept(jobId, "400.00");
    const funded = await run(jobsSubcommand, ["fund", jobId, "--yes", "--json"]);
    expect(funded.code, JSON.stringify(funded.env)).toBe(0);
    expect(funded.env.data.job_state).toBe("active");

    const artifactPath = join(tempDir, "result.txt");
    writeFileSync(artifactPath, "deliverable\n", "utf8");
    const delivered = await run(jobsSubcommand, [
      "deliver",
      jobId,
      "--milestone",
      "ms_1",
      "--artifact",
      artifactPath,
      "--json",
    ]);
    expect(delivered.code).toBe(0);
    const verified = await run(jobsSubcommand, [
      "verify",
      jobId,
      "--milestone",
      "ms_1",
      "--decision",
      "accepted",
      "--json",
    ]);
    expect(verified.code).toBe(0);

    setEnv("DIRGHA_JOBS_MOCK_RAIL", "pending");
    const paid = await run(jobsSubcommand, [
      "pay",
      jobId,
      "--milestone",
      "ms_1",
      "--yes",
      "--json",
    ]);
    expect(paid.code).toBe(3);
    expect(paid.env.data).toMatchObject({
      paid: false,
      milestone_paid: false,
      payment_status: "pending",
      funds_state: "release_pending",
      external_state: "pending",
      operation_status: "pending",
    });
    expect(paid.env.data.payment_receipt).toBeNull();
  });

  it("opens a scoped dispute and refuses to pay a disputed milestone", async () => {
    const draftPath = writeSmallDraft();
    const jobId = await postAndPublish(draftPath);
    await bidAndAccept(jobId, "400.00");
    const funded = await run(jobsSubcommand, ["fund", jobId, "--yes", "--json"]);
    expect(funded.code).toBe(0);
    const artifactPath = join(tempDir, "result.txt");
    writeFileSync(artifactPath, "deliverable\n", "utf8");
    const delivered = await run(jobsSubcommand, [
      "deliver",
      jobId,
      "--milestone",
      "ms_1",
      "--artifact",
      artifactPath,
      "--json",
    ]);
    expect(delivered.code).toBe(0);
    const reasonPath = join(tempDir, "reason.txt");
    writeFileSync(reasonPath, "deliverable does not match the agreed scope\n", "utf8");
    const disputed = await run(jobsSubcommand, [
      "dispute",
      jobId,
      "--milestone",
      "ms_1",
      "--reason",
      reasonPath,
      "--evidence",
      `sha256:${"f".repeat(64)}`,
      "--json",
    ]);
    expect(disputed.code, JSON.stringify(disputed.env)).toBe(0);
    expect(disputed.env.data).toMatchObject({
      job_state: "disputed",
      execution_state: "disputed",
      funds_state: "reserved",
    });
    expect(disputed.env.data.dispute).toMatchObject({
      milestone_id: "ms_1",
      status: "open",
    });
    const pay = await run(jobsSubcommand, [
      "pay",
      jobId,
      "--milestone",
      "ms_1",
      "--yes",
      "--json",
    ]);
    expect(pay.code).toBe(1);
    expect(pay.env.error.code).toBe("CONFLICT");
  });

  it("supports dry-run on mutations without changing state", async () => {
    const draftPath = writeSmallDraft();
    const jobId = await postAndPublish(draftPath);
    const before = readFileSync(statePath, "utf8");
    const bidDry = await run(jobsSubcommand, [
      "bid",
      jobId,
      "--price",
      "400.00",
      "--currency",
      "usd_cents",
      "--worker",
      "principal_worker_01",
      "--capability",
      "digital.research",
      "--jurisdiction",
      "NL",
      "--dry-run",
      "--json",
    ]);
    expect(bidDry.code).toBe(0);
    expect(bidDry.env.data).toMatchObject({ dry_run: true, action: "bid" });
    expect(readFileSync(statePath, "utf8")).toBe(before);
    const fundDry = await run(jobsSubcommand, [
      "fund",
      jobId,
      "--yes",
      "--dry-run",
      "--json",
    ]);
    expect(fundDry.code).toBe(0);
    expect(fundDry.env.data).toMatchObject({ dry_run: true, action: "fund" });
    expect(readFileSync(statePath, "utf8")).toBe(before);
  });

  it("reports a service refusal as a JSON error envelope", async () => {
    const draftPath = writeSmallDraft();
    const jobId = await postAndPublish(draftPath);
    const missing = await run(jobsSubcommand, ["show", "job_missing_0001", "--json"]);
    expect(missing.code).toBe(1);
    expect(missing.env).toMatchObject({
      ok: false,
      error: { code: "NOT_FOUND" },
    });
    const badBid = await run(jobsSubcommand, [
      "bid",
      jobId,
      "--price",
      "400.00",
      "--currency",
      "usd_cents",
      "--worker",
      "principal_worker_01",
      "--capability",
      "digital.research",
      "--jurisdiction",
      "NL",
      "--json",
    ]);
    expect(badBid.code).toBe(0);
    const secondBid = await run(jobsSubcommand, [
      "bid",
      jobId,
      "--price",
      "400.00",
      "--currency",
      "usd_cents",
      "--worker",
      "principal_worker_01",
      "--capability",
      "digital.research",
      "--jurisdiction",
      "NL",
      "--json",
    ]);
    expect(secondBid.code).toBe(0);
  });
});
