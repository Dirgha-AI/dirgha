import { describe, expect, it } from "vitest";
import { doctorStack } from "../doctor.js";
import { availableModules, moduleManifest, stackManifest } from "./fixtures.js";

describe("stack doctor", () => {
  it("reports compatibility and declared health metadata without claiming startup", () => {
    const modules = availableModules();
    modules[0] = moduleManifest({
      health: { healthy: true, message: "ready", details: { engine: "wasm" } },
    });
    modules[1] = moduleManifest({
      name: "arniko",
      version: "0.3.0",
      artifact: { digest: "sha256:fedcba9876543210fedcba9876543210", signatureRef: "release-signing-key" },
      health: { healthy: true },
    });
    const report = doctorStack(stackManifest(), modules);
    expect(report.ok).toBe(true);
    expect(report.lifecycle).toBe("not-started");
    expect(report.compatibility.every((entry) => entry.compatible)).toBe(true);
    expect(report.health).toEqual([
      { name: "lokahi", status: "healthy", message: "ready", details: { engine: "wasm" } },
      { name: "arniko", status: "healthy" },
    ]);
  });

  it("marks absent health metadata unknown instead of healthy", () => {
    const report = doctorStack(stackManifest(), availableModules());
    expect(report.ok).toBe(true);
    expect(report.health.every((entry) => entry.status === "unknown")).toBe(true);
    expect(report.warnings.filter((warning) => warning.includes("health metadata not reported"))).toHaveLength(2);
    expect(report.warnings.filter((warning) => warning.includes("artifact."))).toHaveLength(4);
  });

  it("fails closed when a module reports unhealthy", () => {
    const modules = availableModules();
    modules[0] = moduleManifest({ health: { healthy: false, message: "gate unavailable" } });
    const report = doctorStack(stackManifest(), modules);
    expect(report.ok).toBe(false);
    expect(report.health[0]).toMatchObject({ status: "unhealthy", message: "gate unavailable" });
  });

  it("fails closed when a required module is missing", () => {
    const report = doctorStack(stackManifest(), [moduleManifest()]);
    expect(report.ok).toBe(false);
    expect(report.errors).toContain("missing module: arniko");
    expect(report.health[1]).toMatchObject({ status: "unknown", message: "module unavailable" });
  });
});
