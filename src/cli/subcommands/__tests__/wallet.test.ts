/**
 * In-process CLI tests for `dirgha wallet` (balance, caps, approvals).
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { walletSubcommand } from "../wallet.js";

let tempDir = "";
let savedEnv: Record<string, string | undefined> = {};

function setEnv(name: string, value: string | undefined): void {
  if (!(name in savedEnv)) savedEnv[name] = process.env[name];
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

beforeEach(() => {
  savedEnv = {};
  tempDir = mkdtempSync(join(tmpdir(), "dirgha-wallet-cli-"));
  setEnv("DIRGHA_JOBS_STATE", join(tempDir, "jobs-state.json"));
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

async function run(argv: string[]): Promise<{ code: number; out: string; err: string; env?: any }> {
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
    code = await walletSubcommand.run(argv, { cwd: tempDir });
  } finally {
    so.mockRestore();
    se.mockRestore();
  }
  const text = out.join("");
  let env: any;
  if (argv.includes("--json")) {
    const lines = text.split("\n").filter((line) => line.trim() !== "");
    expect(lines, `expected one JSON line, got: ${text}`).toHaveLength(1);
    env = JSON.parse(lines[0]!);
  }
  return { code, out: text, err: err.join(""), env };
}

const CAPS = {
  per_transaction_max_minor: "150000",
  daily_max_minor: "300000",
  job_max_minor: "250000",
  allowed_jurisdictions: ["NL", "EU"],
  allowed_categories: ["digital", "compute"],
  min_approvals: 1,
  approval_threshold_minor: "60000",
};

describe("dirgha wallet CLI", () => {
  it("shows inert help and rejects usage errors", async () => {
    const help = await run(["--help"]);
    expect(help.code).toBe(0);
    expect(help.out).toContain("Usage: dirgha wallet");
    expect((await run(["unknown", "--json"])).code).toBe(2);
    expect((await run(["approvals", "--approve", "a", "--deny", "b", "--json"])).code).toBe(2);
  });

  it("reports balance and caps with honest simulated state", async () => {
    const balance = await run(["balance", "--json"]);
    expect(balance.code).toBe(0);
    expect(balance.env.data).toMatchObject({
      wallet_id: "wal_workshop_coop",
      currency: "usd_cents",
      available_minor: "500000",
      reserved_minor: "0",
      pending_minor: "0",
      external_state: "simulated_confirmed",
      simulated: true,
      backend: "mock",
    });
    const caps = await run(["caps", "--json"]);
    expect(caps.code).toBe(0);
    expect(caps.env.data.caps).toMatchObject({
      policy_revision: 1,
      per_transaction_max_minor: "200000",
      daily_max_minor: "400000",
      job_max_minor: "300000",
      min_approvals: 1,
      approval_threshold_minor: "50000",
      simulated: true,
    });
    expect(caps.env.data.pending_change).toBeNull();
    const human = await run(["balance"]);
    expect(human.code).toBe(0);
    expect(human.out).toContain("available: 5000.00");
    expect(human.out).toContain("Backend: local simulated service");
  });

  it("requires approval for cap changes and applies them only after approval", async () => {
    const capsPath = join(tempDir, "caps.json");
    writeFileSync(capsPath, JSON.stringify(CAPS), "utf8");
    const dry = await run(["caps", "--set", capsPath, "--dry-run", "--json"]);
    expect(dry.code).toBe(0);
    expect(dry.env.data).toMatchObject({ dry_run: true, action: "set_caps" });

    const requested = await run(["caps", "--set", capsPath, "--json"]);
    expect(requested.code).toBe(3);
    expect(requested.env.data).toMatchObject({
      status: "NEEDS_APPROVAL",
      approval_required: true,
      caps: { policy_revision: 1 },
    });
    const approvalId = requested.env.data.pending_change.approval_id as string;
    expect(requested.env.data.pending_change).toMatchObject({
      kind: "cap_change",
      status: "pending",
    });

    const list = await run(["approvals", "--json"]);
    expect(list.code).toBe(0);
    expect(list.env.data.count).toBe(1);
    expect(list.env.data.approvals[0].approval_id).toBe(approvalId);

    const approved = await run([
      "approvals",
      "--approve",
      approvalId,
      "--approver",
      "principal_approver_01",
      "--json",
    ]);
    expect(approved.code, JSON.stringify(approved.env)).toBe(0);
    expect(approved.env.data).toMatchObject({
      applied: true,
      approval: { status: "approved" },
      caps: {
        policy_revision: 2,
        per_transaction_max_minor: "150000",
        daily_max_minor: "300000",
        job_max_minor: "250000",
        approval_threshold_minor: "60000",
      },
    });
    const after = await run(["caps", "--json"]);
    expect(after.env.data.caps.policy_revision).toBe(2);
    expect(after.env.data.caps.per_transaction_max_minor).toBe("150000");
    expect(after.env.data.pending_change).toBeNull();
  });

  it("retains denied cap-change requests without applying them", async () => {
    const capsPath = join(tempDir, "caps.json");
    writeFileSync(capsPath, JSON.stringify(CAPS), "utf8");
    const requested = await run(["caps", "--set", capsPath, "--json"]);
    const approvalId = requested.env.data.pending_change.approval_id as string;
    const denied = await run([
      "approvals",
      "--deny",
      approvalId,
      "--approver",
      "principal_approver_01",
      "--json",
    ]);
    expect(denied.code).toBe(1);
    expect(denied.env.data.approval.status).toBe("denied");
    expect(denied.env.data.applied).toBe(false);
    const caps = await run(["caps", "--json"]);
    expect(caps.env.data.caps.policy_revision).toBe(1);
    const list = await run(["approvals", "--json"]);
    expect(list.env.data.approvals[0].status).toBe("denied");
  });

  it("rejects malformed caps documents", async () => {
    const capsPath = join(tempDir, "bad-caps.json");
    writeFileSync(
      capsPath,
      JSON.stringify({ ...CAPS, per_transaction_max_minor: "0", extra: true }),
      "utf8",
    );
    const result = await run(["caps", "--set", capsPath, "--json"]);
    expect(result.code).toBe(1);
    expect(result.env.error.code).toBe("INVALID_ARGUMENT");
    expect(result.env.error.message).toContain("unknown_field:extra");
  });
});
