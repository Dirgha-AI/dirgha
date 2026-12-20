/**
 * Global dry-run switch and fail-closed dispatch gate.
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  assertRealDispatchAllowed,
  DIRGHA_DRY_RUN_ENV,
  DRY_RUN_ENV,
  DRY_RUN_OVERRIDE_ENV,
  DryRunRefusalError,
  dryRunOverrideFor,
  dryRunRequested,
  isTruthyFlag,
  makeDryRunPlan,
  realDispatchAllowed,
  renderDryRunPlan,
  shouldPlanDispatch,
} from "../dry-run.js";
import { registerGPUJob } from "../../gpu/jobs.js";

const saved = new Map<string, string | undefined>();

beforeEach(() => {
  for (const key of [DRY_RUN_ENV, DIRGHA_DRY_RUN_ENV, DRY_RUN_OVERRIDE_ENV]) {
    saved.set(key, process.env[key]);
    delete process.env[key];
  }
});

afterEach(() => {
  for (const [key, value] of saved) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  saved.clear();
});

describe("dry-run switch", () => {
  it("is off by default and accepts the documented truthy spellings", () => {
    expect(dryRunRequested()).toBe(false);
    for (const value of ["1", "true", "YES", " on "]) {
      expect(isTruthyFlag(value)).toBe(true);
    }
    for (const value of ["", "0", "false", "off", "no", undefined]) {
      expect(isTruthyFlag(value)).toBe(false);
    }
    process.env[DRY_RUN_ENV] = "1";
    expect(dryRunRequested()).toBe(true);
    delete process.env[DRY_RUN_ENV];
    process.env[DIRGHA_DRY_RUN_ENV] = "true";
    expect(dryRunRequested()).toBe(true);
  });

  it("refuses a real dispatch while DRY_RUN is set", () => {
    process.env[DRY_RUN_ENV] = "1";
    expect(realDispatchAllowed("spend")).toBe(false);
    expect(() => assertRealDispatchAllowed("spend")).toThrow(DryRunRefusalError);
    try {
      assertRealDispatchAllowed("deploy");
    } catch (error) {
      expect(error).toBeInstanceOf(DryRunRefusalError);
      expect((error as DryRunRefusalError).code).toBe("DRY-RUN-REFUSED");
      expect((error as DryRunRefusalError).kind).toBe("deploy");
    }
  });

  it("needs both the call-site override and the environment override", () => {
    process.env[DRY_RUN_ENV] = "1";
    // Env override alone is not enough: the call site must ask for real.
    process.env[DRY_RUN_OVERRIDE_ENV] = "1";
    expect(realDispatchAllowed("spend")).toBe(false);
    expect(realDispatchAllowed("spend", { override: true })).toBe(true);
    // Call-site override alone is not enough: the operator must allow it.
    delete process.env[DRY_RUN_OVERRIDE_ENV];
    expect(realDispatchAllowed("spend", { override: true })).toBe(false);
  });

  it("supports per-kind overrides", () => {
    process.env[DRY_RUN_ENV] = "1";
    process.env[DRY_RUN_OVERRIDE_ENV] = "deploy, mail-send";
    expect(dryRunOverrideFor("deploy")).toBe(true);
    expect(dryRunOverrideFor("mail-send")).toBe(true);
    expect(dryRunOverrideFor("spend")).toBe(false);
    expect(realDispatchAllowed("deploy", { override: true })).toBe(true);
    expect(realDispatchAllowed("spend", { override: true })).toBe(false);
  });

  it("plans by default, honours an explicit flag, and never plans when a real run is allowed", () => {
    expect(shouldPlanDispatch(undefined, "spend")).toBe(false);
    expect(shouldPlanDispatch(true, "spend")).toBe(true);

    process.env[DRY_RUN_ENV] = "1";
    expect(shouldPlanDispatch(undefined, "spend")).toBe(true);
    expect(shouldPlanDispatch(true, "spend")).toBe(true);
    // Explicit false is a real-run request; the adapter guard, not the planner,
    // decides it - which is how a DRY_RUN bypass becomes a refusal.
    expect(shouldPlanDispatch(false, "spend")).toBe(false);

    process.env[DRY_RUN_OVERRIDE_ENV] = "spend";
    expect(shouldPlanDispatch(undefined, "spend", { override: true })).toBe(false);
  });

  it("renders a deterministic plan with no side effect claim", () => {
    const plan = makeDryRunPlan("mail-send", "send one message", ["validate", "insert"]);
    const first = renderDryRunPlan(plan);
    expect(first).toBe(renderDryRunPlan(plan));
    expect(first).toContain("dry-run: mail-send");
    expect(first).toContain("1. validate");
    expect(first).toContain("2. insert");
    expect(first).toContain("no side effects were performed");
    expect(plan.dispatched).toBe(false);
  });
});

describe("adapter boundary", () => {
  it("registerGPUJob refuses and writes nothing under DRY_RUN", async () => {
    process.env[DRY_RUN_ENV] = "1";
    const jobsFile = join(homedir(), ".dirgha", "gpu-jobs.json");
    await expect(
      registerGPUJob({ provider: "test", gpuType: "A100", costPerHr: 1 }),
    ).rejects.toMatchObject({ code: "DRY-RUN-REFUSED" });
    expect(existsSync(jobsFile)).toBe(false);
  });
});
