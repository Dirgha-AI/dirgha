import { describe, expect, it } from "vitest";
import {
  createCertificatePinAdapter,
  runPinRotationDrill,
  validatePinPolicy,
  type PinPolicyConfig,
} from "../security/cert-pinning";

const HOST = "api.dirgha.ai";
const PRIMARY = `sha256/${"A".repeat(43)}=`;
const BACKUP = `sha256/${"B".repeat(43)}=`;
const NEXT = `sha256/${"C".repeat(43)}=`;
const INTERMEDIATE = `sha256/${"D".repeat(43)}=`;
const UNKNOWN = `sha256/${"Z".repeat(43)}=`;

function release(pins: readonly string[], extra: Partial<PinPolicyConfig> = {}) {
  return createCertificatePinAdapter({
    host: HOST,
    pins,
    mode: "release",
    ...extra,
  });
}

describe("certificate pinning policy", () => {
  it("accepts a release policy with primary and backup pins", () => {
    const adapter = release([PRIMARY, BACKUP]);
    const validation = adapter.validate();
    expect(validation.valid).toBe(true);
    expect(validation.errors).toEqual([]);
    expect(adapter.pinCount).toBe(2);
  });

  it("rejects duplicate or malformed pins", () => {
    expect(validatePinPolicy({ host: HOST, pins: [PRIMARY, PRIMARY], mode: "release" }).valid).toBe(false);
    const malformed = validatePinPolicy({ host: HOST, pins: [PRIMARY, "sha256/short"], mode: "release" });
    expect(malformed.valid).toBe(false);
    expect(malformed.errors.join(" ")).toContain("invalid pin format");
  });

  it("fails closed when release mode has no pins", () => {
    const adapter = release([]);
    expect(adapter.validate().valid).toBe(false);
    const decision = adapter.evaluate([PRIMARY]);
    expect(decision.ok).toBe(false);
    if (!decision.ok) {
      expect(decision.reason).toBe("no-pins");
    }
  });

  it("fails closed when release mode has a single pin", () => {
    const adapter = release([PRIMARY]);
    expect(adapter.validate().valid).toBe(false);
    const decision = adapter.evaluate([PRIMARY]);
    expect(decision.ok).toBe(false);
    if (!decision.ok) {
      expect(decision.reason).toBe("insufficient-pins");
    }
  });

  it("allows development builds without pins as an explicit bypass", () => {
    const adapter = createCertificatePinAdapter({ host: HOST, pins: [], mode: "development" });
    expect(adapter.validate().valid).toBe(true);
    expect(adapter.validate().warnings.length).toBeGreaterThan(0);
    const decision = adapter.evaluate([UNKNOWN]);
    expect(decision).toMatchObject({ ok: true, bypassed: true, matchedPin: null, violation: false });
  });

  it("accepts the backup pin and any matching certificate in the chain", () => {
    const adapter = release([PRIMARY, BACKUP]);
    const viaBackup = adapter.evaluate([BACKUP]);
    expect(viaBackup).toMatchObject({ ok: true, matchedPin: BACKUP, bypassed: false, violation: false });
    const viaIntermediate = adapter.evaluate([UNKNOWN, INTERMEDIATE]);
    expect(viaIntermediate.ok).toBe(false);
    const viaChain = release([INTERMEDIATE, PRIMARY]).evaluate([UNKNOWN, INTERMEDIATE]);
    expect(viaChain).toMatchObject({ ok: true, matchedPin: INTERMEDIATE });
  });

  it("rejects an unpinned chain and a mismatched host", () => {
    const adapter = release([PRIMARY, BACKUP]);
    const mismatch = adapter.evaluate([UNKNOWN]);
    expect(mismatch.ok).toBe(false);
    if (!mismatch.ok) {
      expect(mismatch.reason).toBe("pin-mismatch");
    }
    const hostDecision = adapter.evaluate([PRIMARY], "evil.example");
    expect(hostDecision.ok).toBe(false);
    if (!hostDecision.ok) {
      expect(hostDecision.reason).toBe("host-mismatch");
    }
    const emptyChain = adapter.evaluate([]);
    expect(emptyChain.ok).toBe(false);
  });

  it("keeps report-only violations visible without accepting unpinned policies", () => {
    const reportOnly = release([PRIMARY, BACKUP], { reportOnly: true });
    expect(reportOnly.evaluate([UNKNOWN])).toMatchObject({
      ok: true,
      matchedPin: null,
      violation: true,
    });
    expect(release([], { reportOnly: true }).evaluate([PRIMARY]).ok).toBe(false);
    expect(reportOnly.validate().warnings.join(" ")).toContain("report-only");
  });
});

describe("pin rotation drill", () => {
  it("keeps connections alive with either pin set during the overlap window", () => {
    const report = runPinRotationDrill({
      host: HOST,
      currentPins: [PRIMARY, BACKUP],
      nextPins: [BACKUP, NEXT],
      beforeChain: [PRIMARY],
      rotatedChain: [NEXT],
    });
    expect(report.passed).toBe(true);
    const byName = Object.fromEntries(report.steps.map((step) => [step.name, step.passed]));
    expect(byName["overlap-accepts-old-chain"]).toBe(true);
    expect(byName["overlap-accepts-new-chain"]).toBe(true);
    expect(byName["unknown-chain-rejected"]).toBe(true);
    expect(byName["no-pins-fails-closed"]).toBe(true);
    expect(byName["single-pin-fails-closed"]).toBe(true);
  });

  it("accepts a chain during overlap even when the server presents an intermediate", () => {
    const report = runPinRotationDrill({
      host: HOST,
      currentPins: [PRIMARY, BACKUP],
      nextPins: [INTERMEDIATE, NEXT],
      beforeChain: [UNKNOWN, PRIMARY],
      rotatedChain: [UNKNOWN, NEXT],
    });
    expect(report.passed).toBe(true);
  });

  it("fails when nothing rotates", () => {
    const report = runPinRotationDrill({
      host: HOST,
      currentPins: [PRIMARY, BACKUP],
      nextPins: [PRIMARY, BACKUP],
      beforeChain: [PRIMARY],
      rotatedChain: [BACKUP],
    });
    expect(report.passed).toBe(false);
    expect(report.steps.find((step) => step.name === "new-pin-introduced")?.passed).toBe(false);
  });

  it("fails when an unknown chain is accepted", () => {
    const report = runPinRotationDrill({
      host: HOST,
      currentPins: [PRIMARY, BACKUP],
      nextPins: [BACKUP, NEXT],
      beforeChain: [PRIMARY],
      rotatedChain: [NEXT],
      unknownChain: [PRIMARY],
    });
    expect(report.passed).toBe(false);
    expect(report.steps.find((step) => step.name === "unknown-chain-rejected")?.passed).toBe(false);
  });

  it("fails when the current or next set has fewer than two pins", () => {
    const singleCurrent = runPinRotationDrill({
      host: HOST,
      currentPins: [PRIMARY],
      nextPins: [PRIMARY, NEXT],
      beforeChain: [PRIMARY],
      rotatedChain: [NEXT],
    });
    expect(singleCurrent.passed).toBe(false);
    expect(singleCurrent.steps.find((step) => step.name === "current-policy-valid")?.passed).toBe(false);
  });
});
