/**
 * DI gate table honesty: every gate DI1–DI9 is present exactly once, a
 * non-gap status cites evidence that actually exists, a documented gap
 * never claims a pass, and gates that depend on an unavailable capability
 * are refused rather than silently downgraded.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { existsSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { DI_GATES, diGate, type DiGateId } from "../di-gates.js";
import { checkRequiredCapabilities, type RunnerCapabilities } from "../index.js";
import { RunnerCapabilityError } from "../iface.js";

const IDS: DiGateId[] = ["DI1", "DI2", "DI3", "DI4", "DI5", "DI6", "DI7", "DI8", "DI9"];

describe("DI gate table", () => {
  it("lists every gate exactly once", () => {
    expect(DI_GATES.map((gate) => gate.id)).toEqual(IDS);
    for (const id of IDS) expect(diGate(id)?.id).toBe(id);
    expect(diGate("DI10" as DiGateId)).toBeUndefined();
  });

  it("never claims a pass without evidence, and gaps list what is missing", () => {
    for (const gate of DI_GATES) {
      expect(gate.title.length, gate.id).toBeGreaterThan(0);
      expect(["covered", "partial", "documented-gap"]).toContain(gate.status);
      if (gate.status !== "documented-gap") {
        expect(gate.evidence.length, `${gate.id} needs evidence`).toBeGreaterThan(0);
      }
      for (const path of gate.evidence) {
        expect(existsSync(join(process.cwd(), path)), `${gate.id}: ${path}`).toBe(true);
      }
      if (gate.status === "documented-gap") {
        expect(gate.gaps.length, `${gate.id} documented gap needs a reason`).toBeGreaterThan(0);
      }
    }
  });

  it("does not claim full coverage for a gate with listed gaps", () => {
    for (const gate of DI_GATES) {
      if (gate.gaps.length > 0) expect(gate.status, gate.id).not.toBe("covered");
    }
  });

  it("refuses a snapshot capability instead of silently downgrading (DI7)", () => {
    const caps: RunnerCapabilities = {
      adapter: "test",
      isolationTier: "none",
      platform: "linux",
      streaming: true,
      cancel: true,
      durable: true,
      fileMaterialization: true,
      worktreeMaterialization: true,
      snapshot: false,
      network: "allow",
      secrets: false,
      maxConcurrency: null,
    };
    expect(() => checkRequiredCapabilities(caps, { snapshot: true })).toThrow(
      RunnerCapabilityError,
    );
    expect(() => checkRequiredCapabilities(caps, { secrets: true })).toThrow(
      RunnerCapabilityError,
    );
    expect(() => checkRequiredCapabilities(caps, { isolationTier: "sandbox" })).toThrow(
      RunnerCapabilityError,
    );
    expect(() => checkRequiredCapabilities(caps, {})).not.toThrow();
  });
});
