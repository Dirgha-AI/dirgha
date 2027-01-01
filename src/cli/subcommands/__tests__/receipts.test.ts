/**
 * In-process CLI tests for `dirgha receipts` (list, verify alias, export).
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { receiptsSubcommand } from "../receipts.js";
import { receiptSubcommand } from "../receipt.js";
import { jobsSubcommand } from "../jobs.js";
import {
  buildJobExecutionReceipt,
  readStoredZip,
  type JobExecutionPayload,
} from "../../../jobs/index.js";
import {
  TrustStore,
  publicKeyRawBytes,
  toPrivateKeyObject,
  toPublicKeyObject,
} from "../../../receipts/index.js";

const vectors = JSON.parse(
  readFileSync(new URL("../../../jobs/vectors/job-v1-vectors.json", import.meta.url), "utf8"),
) as { valid_job: Record<string, any> };

let tempDir = "";
let savedEnv: Record<string, string | undefined> = {};

function setEnv(name: string, value: string | undefined): void {
  if (!(name in savedEnv)) savedEnv[name] = process.env[name];
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

beforeEach(() => {
  savedEnv = {};
  tempDir = mkdtempSync(join(tmpdir(), "dirgha-receipts-cli-"));
  setEnv("DIRGHA_JOBS_STATE", join(tempDir, "jobs-state.json"));
  setEnv("DIRGHA_JOBS_KEY_DIR", join(tempDir, "keys"));
  setEnv("DIRGHA_ABUNDANCE_URL", undefined);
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
  subcommand: typeof receiptsSubcommand | typeof receiptSubcommand,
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

function executionPayload(): JobExecutionPayload {
  return {
    schema: "dirgha.job.execution-receipt/v1",
    job_id: vectors.valid_job.job_id,
    milestone_id: "ms_1",
    terms_digest: `sha256:${"a".repeat(64)}`,
    worker_principal_id: "principal_worker_01",
    worker_party_type: "agent",
    authorized_tools: ["artifact.hash"],
    limits: {
      max_tokens: 0,
      max_cost_minor: "70000",
      currency: "usd_cents",
      max_time_seconds: 3600,
    },
    artifact_digest: `sha256:${"b".repeat(64)}`,
    artifact_bytes: 10,
    artifact_files: 1,
    result: "completed",
    started_at: "2026-12-27T10:00:00Z",
    ended_at: "2026-12-27T10:05:00Z",
  };
}

describe("dirgha receipts CLI", () => {
  it("shows inert help and delegates verify to the stable receipt verifier", async () => {
    const help = await run(receiptsSubcommand, ["--help"]);
    expect(help.code).toBe(0);
    expect(help.out).toContain("Usage: dirgha receipts");
    const verifyHelp = await run(receiptsSubcommand, ["verify", "--help"]);
    expect(verifyHelp.code).toBe(0);
    expect(verifyHelp.out).toContain("Usage: dirgha receipt");
    expect((await run(receiptsSubcommand, ["unknown", "--json"])).code).toBe(2);
    expect((await run(receiptsSubcommand, ["list", "--json"])).code).toBe(2);
    expect((await run(receiptsSubcommand, ["export", "job_x", "--json"])).code).toBe(2);
  });

  it("verifies a job.execution receipt through both receipts verify and receipt verify", async () => {
    const privateKey = toPrivateKeyObject(Buffer.alloc(32, 0x55));
    const publicKey = toPublicKeyObject(privateKey);
    const receipt = buildJobExecutionReceipt(executionPayload(), {
      privateKey,
      keyId: "jobs-cli-test-key",
      issuedAt: "2026-12-27T10:05:00Z",
      nonce: "nonce-0000000000000001",
    });
    const receiptPath = join(tempDir, "receipt.json");
    writeFileSync(receiptPath, JSON.stringify(receipt), "utf8");
    const store = new TrustStore();
    store.addKey("jobs-cli-test-key", publicKeyRawBytes(publicKey));
    const trustPath = join(tempDir, "trust.json");
    writeFileSync(trustPath, JSON.stringify(store.toDict()), "utf8");

    const alias = await run(receiptsSubcommand, [
      "verify",
      "--in",
      receiptPath,
      "--trust-store",
      trustPath,
      "--now",
      "2026-12-27T10:06:00Z",
      "--json",
    ]);
    expect(alias.code, JSON.stringify(alias.env)).toBe(0);
    expect(alias.env).toMatchObject({
      ok: true,
      state: "verified",
      kind: "job.execution",
      kind_known: true,
      key_id: "jobs-cli-test-key",
    });
    expect(alias.env.kind_summary.summary).toMatchObject({
      job_id: vectors.valid_job.job_id,
      milestone_id: "ms_1",
      result: "completed",
    });

    const singular = await run(receiptSubcommand, [
      "verify",
      "--in",
      receiptPath,
      "--trust-store",
      trustPath,
      "--now",
      "2026-12-27T10:06:00Z",
      "--json",
    ]);
    expect(singular.code).toBe(0);
    expect(singular.env).toEqual(alias.env);

    const tampered = { ...receipt, payload: { ...receipt.payload, result: "failed" } };
    const tamperedPath = join(tempDir, "tampered.json");
    writeFileSync(tamperedPath, JSON.stringify(tampered), "utf8");
    const failed = await run(receiptsSubcommand, [
      "verify",
      "--in",
      tamperedPath,
      "--trust-store",
      trustPath,
      "--json",
    ]);
    expect(failed.code).toBe(1);
    expect(failed.env).toMatchObject({ ok: false, state: "failed" });
  });

  it("lists receipts and exports a bundle for a published job", async () => {
    const draft = JSON.parse(JSON.stringify(vectors.valid_job)) as Record<string, any>;
    draft.job_id = "job_receipts_0001";
    const draftPath = join(tempDir, "draft.json");
    writeFileSync(draftPath, JSON.stringify(draft), "utf8");
    const posted = await run(jobsSubcommand, [
      "post",
      draftPath,
      "--publish",
      "--yes",
      "--json",
    ]);
    expect(posted.code, JSON.stringify(posted.env)).toBe(0);
    const jobId = posted.env.data.job_id as string;

    const list = await run(receiptsSubcommand, ["list", "--job", jobId, "--json"]);
    expect(list.code).toBe(0);
    expect(list.env.data.receipts).toHaveLength(1);
    expect(list.env.data.receipts[0]).toMatchObject({
      kind: "order",
      state: "published",
      simulated: true,
    });

    const outPath = join(tempDir, "bundle.zip");
    const exported = await run(receiptsSubcommand, [
      "export",
      jobId,
      "--out",
      outPath,
      "--json",
    ]);
    expect(exported.code, JSON.stringify(exported.env)).toBe(0);
    expect(existsSync(outPath)).toBe(true);
    expect(exported.env.data.files).toEqual([
      "job.json",
      "public-view.json",
      "receipts.json",
    ]);
    expect(exported.env.data.manifest.keys_included).toBe(false);
    expect(exported.env.data.manifest.private_inputs_included).toBe(false);
    const entries = readStoredZip(readFileSync(outPath));
    expect(entries.map((entry) => entry.path)).toEqual([
      "job.json",
      "public-view.json",
      "receipts.json",
      "manifest.json",
    ]);
    const publicView = JSON.parse(
      entries.find((entry) => entry.path === "public-view.json")!.data.toString("utf8"),
    );
    expect(publicView.schema).toBe("dirgha.job-public.v1");
    expect(publicView.public_job_id).not.toBe(jobId);

    const missing = await run(receiptsSubcommand, [
      "list",
      "--job",
      "job_missing_0001",
      "--json",
    ]);
    expect(missing.code).toBe(1);
    expect(missing.env.error.code).toBe("NOT_FOUND");
  });
});
