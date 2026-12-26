/**
 * In-process CLI tests for `dirgha market` (workers, providers, worker show,
 * reputation).
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { marketSubcommand } from "../market.js";

let tempDir = "";
let savedEnv: Record<string, string | undefined> = {};

function setEnv(name: string, value: string | undefined): void {
  if (!(name in savedEnv)) savedEnv[name] = process.env[name];
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

beforeEach(() => {
  savedEnv = {};
  tempDir = mkdtempSync(join(tmpdir(), "dirgha-market-cli-"));
  setEnv("DIRGHA_JOBS_STATE", join(tempDir, "jobs-state.json"));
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
    code = await marketSubcommand.run(argv, { cwd: tempDir });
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

describe("dirgha market CLI", () => {
  it("shows inert help and rejects usage errors", async () => {
    const help = await run(["--help"]);
    expect(help.code).toBe(0);
    expect(help.out).toContain("Usage: dirgha market");
    expect((await run(["unknown", "--json"])).code).toBe(2);
    expect((await run(["workers", "--party", "alien", "--json"])).code).toBe(2);
    expect((await run(["workers", "--currency", "usd_float", "--json"])).code).toBe(2);
    expect((await run(["workers", "--max-price-minor", "12.5", "--json"])).code).toBe(2);
    expect((await run(["worker", "show", "--json"])).code).toBe(2);
    expect((await run(["reputation", "--json"])).code).toBe(2);
  });

  it("filters workers deterministically and explains hard-filter refusals", async () => {
    const result = await run([
      "workers",
      "--party",
      "agent",
      "--capability",
      "compute.gpu.batch-inference",
      "--jurisdiction",
      "NL",
      "--json",
    ]);
    expect(result.code).toBe(0);
    expect(result.env.data).toMatchObject({
      count: 6,
      eligible_count: 1,
      simulated: true,
      backend: "mock",
    });
    const eligible = result.env.data.workers.find((match: any) => match.eligible);
    expect(eligible.worker.worker_id).toBe("worker_agent_nl_01");
    expect(eligible.worker.price).toMatchObject({
      amount_minor: "25000",
      currency: "usd_cents",
      unit_basis: "per_job",
      basis: "fixed",
    });
    const filtered = result.env.data.workers.find((match: any) => !match.eligible);
    expect(filtered.worker.worker_id).toBe("worker_agent_expired_01");
    expect(filtered.reasons).toContain("missing_capability:compute.gpu.batch-inference");

    const price = await run([
      "workers",
      "--capability",
      "compute.gpu.batch-inference",
      "--max-price-minor",
      "20000",
      "--currency",
      "usd_cents",
      "--json",
    ]);
    expect(price.code).toBe(0);
    const agent = price.env.data.workers.find(
      (match: any) => match.worker.worker_id === "worker_agent_nl_01",
    );
    expect(agent.eligible).toBe(false);
    expect(agent.reasons).toContain("price_above_max:25000>20000");

    const robot = await run([
      "workers",
      "--party",
      "robot",
      "--jurisdiction",
      "NL",
      "--include-unavailable",
      "--json",
    ]);
    expect(robot.code).toBe(0);
    expect(robot.env.data.eligible_count).toBe(1);

    const human = await run([
      "workers",
      "--party",
      "agent",
      "--capability",
      "compute.gpu.batch-inference",
      "--jurisdiction",
      "NL",
    ]);
    expect(human.code).toBe(0);
    expect(human.out).toContain("ELIGIBLE  worker_agent_nl_01");
    expect(human.out).toContain("FILTERED  worker_agent_expired_01");
    expect(human.out).toContain("Backend: local simulated service");
  });

  it("projects the existing GPU provider registry for --kind compute", async () => {
    const result = await run(["providers", "--kind", "compute", "--json"]);
    expect(result.code).toBe(0);
    expect(result.env.data).toMatchObject({
      kind: "compute",
      source: "gpu-provider-registry",
      simulated: false,
    });
    expect(result.env.data.count).toBeGreaterThanOrEqual(4);
    const ids = result.env.data.providers.map((provider: any) => provider.provider_id);
    expect(ids).toContain("provider_runpod");
    expect(ids).toContain("provider_akash");
    for (const provider of result.env.data.providers) {
      expect(provider.kind).toBe("compute");
      expect(provider.capabilities).toContain("compute.gpu");
      expect(provider.certification.status).toBe("builtin_catalog");
    }
    const filtered = await run([
      "providers",
      "--kind",
      "compute",
      "--jurisdiction",
      "IN",
      "--json",
    ]);
    expect(filtered.code).toBe(0);
    expect(filtered.env.data.count).toBeGreaterThanOrEqual(1);
    const bad = await run(["providers", "--kind", "digital", "--json"]);
    expect(bad.code).toBe(2);
    expect(bad.env.error.code).toBe("INVALID_ARGUMENT");
  });

  it("shows a worker profile and contextual reputation", async () => {
    const show = await run(["worker", "show", "worker_agent_nl_01", "--json"]);
    expect(show.code).toBe(0);
    expect(show.env.data).toMatchObject({
      responsible_principal_id: "principal_agent_operator_01",
      publication_scope: "public",
      simulated: true,
    });
    expect(show.env.data.worker.capabilities).toContain("compute.gpu.batch-inference");
    expect(show.env.data.credentials.length).toBeGreaterThan(0);
    expect(show.env.data.reputation.note).toContain("no universal trust score");

    const reputation = await run(["reputation", "worker_agent_nl_01", "--json"]);
    expect(reputation.code).toBe(0);
    expect(reputation.env.data.capabilities[0]).toMatchObject({
      capability: "compute.gpu.batch-inference",
      completed: 3,
      disputed: 1,
    });
    expect(reputation.env.data.note).toContain("no universal trust score");

    const missing = await run(["worker", "show", "worker_missing", "--json"]);
    expect(missing.code).toBe(1);
    expect(missing.env.error.code).toBe("NOT_FOUND");
  });
});
