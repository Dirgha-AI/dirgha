/**
 * GPU provision/stop dry-run: the plan path spends nothing, dials nothing and
 * writes no job row; an explicit real-run request under DRY_RUN is refused.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { gpuComputeTool } from "../gpu-compute.js";
import type { ToolContext } from "../registry.js";
import { DryRunRefusalError, DRY_RUN_ENV } from "../../safety/dry-run.js";

const ctx: ToolContext = {
  cwd: process.cwd(),
  env: {},
  sessionId: "gpu-dry-run-test",
  signal: new AbortController().signal,
  sandbox: null,
  sandboxMode: "off",
};

const savedDryRun = process.env[DRY_RUN_ENV];

beforeEach(() => {
  delete process.env[DRY_RUN_ENV];
});

afterEach(() => {
  vi.restoreAllMocks();
  if (savedDryRun === undefined) delete process.env[DRY_RUN_ENV];
  else process.env[DRY_RUN_ENV] = savedDryRun;
});

describe("gpu_compute dry-run", () => {
  it("plans provision with zero network calls and no job row", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const jobsFile = join(homedir(), ".dirgha", "gpu-jobs.json");

    const result = await gpuComputeTool.execute(
      { action: "provision", gpuType: "NVIDIA A100 80GB", hours: 2, dryRun: true },
      ctx,
    );

    expect(result.isError).toBeFalsy();
    expect(result.content).toContain("dry-run: spend");
    expect(result.content).toContain("would call");
    expect(result.content).toContain("no side effects were performed");
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(existsSync(jobsFile)).toBe(false);
    expect(result.data).toMatchObject({ dryRun: true });
  });

  it("plans by default while DRY_RUN is set, and refuses an explicit real run", async () => {
    process.env[DRY_RUN_ENV] = "1";
    const fetchSpy = vi.spyOn(globalThis, "fetch");

    const planned = await gpuComputeTool.execute(
      { action: "provision", gpuType: "NVIDIA A100 80GB", hours: 1 },
      ctx,
    );
    expect(planned.isError).toBeFalsy();
    expect(planned.content).toContain("dry-run: spend");

    await expect(
      gpuComputeTool.execute(
        { action: "provision", gpuType: "NVIDIA A100 80GB", hours: 1, dryRun: false },
        ctx,
      ),
    ).rejects.toBeInstanceOf(DryRunRefusalError);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("plans stop without destroying anything", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const result = await gpuComputeTool.execute(
      { action: "stop", provider: "runpod", instanceId: "pod-123", dryRun: true },
      ctx,
    );
    expect(result.isError).toBeFalsy();
    expect(result.content).toContain("would call runpod.destroy(pod-123)");
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
