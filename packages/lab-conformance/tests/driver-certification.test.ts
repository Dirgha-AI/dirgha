import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  DEFAULT_DRIVER_CERTIFICATION_ISSUED_AT,
  DEFAULT_DRIVER_CERTIFICATION_VALID_UNTIL,
  DEFAULT_DRIVER_REGISTRY_UPDATED_AT,
  DRIVER_CERTIFICATION_SCHEMA,
  DRIVER_REGISTRY_SCHEMA,
  DRIVER_REGISTRY_VERIFICATION_SCHEMA,
  certifyDriverReport,
  createDriverRegistry,
  validateDriverCertificationRecord,
  validateDriverRegistry,
  verifyDriverRegistry,
  type DriverCertificationRecord,
  type DriverConformanceReport,
} from "../src/index.js";

const ISSUED_AT = "2026-01-01T00:00:00.000Z";
const VALID_UNTIL = "2027-01-01T00:00:00.000Z";
const REPORT_SHA256 = "a".repeat(64);

function passingReport(): DriverConformanceReport {
  return {
    schema: "dirgha.lab.driver-conformance/1",
    driver: {
      name: "reader-driver",
      mode: "supervised",
      instrument_id: "reader-1",
      kind: "plate-reader",
    },
    passed: true,
    summary: { total: 1, passed: 1, failed: 0, skipped: 0 },
    checks: [{ id: "identity", name: "identity", status: "passed", details: [] }],
  };
}

function certification(overrides: Partial<DriverCertificationRecord> = {}): DriverCertificationRecord {
  return {
    schema: DRIVER_CERTIFICATION_SCHEMA,
    certification_id: "certification-1",
    driver_name: "reader-driver",
    instrument_id: "reader-1",
    kind: "plate-reader",
    mode: "supervised",
    conformance_report_sha256: REPORT_SHA256,
    level: "contract",
    issued_at: ISSUED_AT,
    valid_until: VALID_UNTIL,
    report_summary: { total: 1, passed: 1, failed: 0, skipped: 0 },
    passed: true,
    ...overrides,
  };
}

describe("driver certification record validation", () => {
  it("accepts a complete record with or without notes", () => {
    expect(validateDriverCertificationRecord(certification())).toEqual([]);
    expect(validateDriverCertificationRecord(certification({ notes: "Reviewed offline" }))).toEqual([]);
  });

  it("rejects an expiry equal to or earlier than issuance", () => {
    expect(validateDriverCertificationRecord(certification({ valid_until: ISSUED_AT })).join(" "))
      .toContain("valid_until must be after issued_at");
    expect(validateDriverCertificationRecord(certification({ valid_until: "2025-12-31T23:59:59.999Z" })).join(" "))
      .toContain("valid_until must be after issued_at");
  });

  it("rejects malformed identifiers, enums, hashes, timestamps and notes", () => {
    const malformed = {
      ...certification(),
      certification_id: " ",
      driver_name: "",
      instrument_id: null,
      kind: 7,
      mode: "manual",
      level: "physical",
      conformance_report_sha256: "A".repeat(64),
      issued_at: "not-a-date",
      valid_until: "also-not-a-date",
      notes: "",
    };
    const errors = validateDriverCertificationRecord(malformed).join(" ");
    expect(errors).toContain("certification_id must be a non-empty string");
    expect(errors).toContain("driver_name must be a non-empty string");
    expect(errors).toContain("instrument_id must be a non-empty string");
    expect(errors).toContain("kind must be a non-empty string");
    expect(errors).toContain("mode is unknown");
    expect(errors).toContain("level is unknown");
    expect(errors).toContain("conformance_report_sha256 must be lowercase sha256 hex");
    expect(errors).toContain("issued_at must be an ISO timestamp");
    expect(errors).toContain("valid_until must be an ISO timestamp");
    expect(errors).toContain("notes must be a non-empty string");
  });

  it("rejects false passed claims and inconsistent report summaries", () => {
    const falseClaim = { ...certification(), passed: false } as unknown as DriverCertificationRecord;
    expect(validateDriverCertificationRecord(falseClaim)).toContain("passed must be true for a certification");
    const badSummary = certification({ report_summary: { total: 2, passed: 1, failed: 0, skipped: 0 } });
    expect(validateDriverCertificationRecord(badSummary).join(" ")).toContain("counts must add up");
    const failedSummary = certification({ report_summary: { total: 1, passed: 0, failed: 1, skipped: 0 } });
    expect(validateDriverCertificationRecord(failedSummary)).toContain("report_summary.failed must be 0 for a certification");
  });
});

describe("certifyDriverReport", () => {
  it("certifies a passing report with deterministic defaults and a report snapshot", () => {
    const record = certifyDriverReport(passingReport());
    expect(record).toMatchObject({
      schema: DRIVER_CERTIFICATION_SCHEMA,
      driver_name: "reader-driver",
      instrument_id: "reader-1",
      kind: "plate-reader",
      mode: "supervised",
      level: "contract",
      issued_at: DEFAULT_DRIVER_CERTIFICATION_ISSUED_AT,
      valid_until: DEFAULT_DRIVER_CERTIFICATION_VALID_UNTIL,
      report_summary: { total: 1, passed: 1, failed: 0, skipped: 0 },
      passed: true,
    });
    expect(record.certification_id).toMatch(/^driver-certification-[a-f0-9]{64}$/);
    expect(record.conformance_report_sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(validateDriverCertificationRecord(record)).toEqual([]);
  });

  it("hashes the complete report as canonical JSON deterministically", () => {
    const canonical = '{"checks":[{"details":[],"id":"identity","name":"identity","status":"passed"}],"driver":{"instrument_id":"reader-1","kind":"plate-reader","mode":"supervised","name":"reader-driver"},"passed":true,"schema":"dirgha.lab.driver-conformance/1","summary":{"failed":0,"passed":1,"skipped":0,"total":1}}';
    const expected = createHash("sha256").update(canonical, "utf8").digest("hex");
    const first = certifyDriverReport(passingReport());
    const second = certifyDriverReport(passingReport());
    expect(first.conformance_report_sha256).toBe(expected);
    expect(second).toEqual(first);
  });

  it("produces the same hash when object keys are inserted in a different order", () => {
    const report = passingReport();
    const reordered: DriverConformanceReport = {
      checks: report.checks,
      driver: {
        kind: report.driver.kind,
        instrument_id: report.driver.instrument_id,
        name: report.driver.name,
        mode: report.driver.mode,
      },
      summary: {
        skipped: report.summary.skipped,
        failed: report.summary.failed,
        passed: report.summary.passed,
        total: report.summary.total,
      },
      passed: report.passed,
      schema: report.schema,
    };
    expect(certifyDriverReport(reordered).conformance_report_sha256)
      .toBe(certifyDriverReport(report).conformance_report_sha256);
  });

  it("refuses failing and malformed reports", () => {
    const failing: DriverConformanceReport = {
      ...passingReport(),
      passed: false,
      summary: { total: 1, passed: 0, failed: 1, skipped: 0 },
      checks: [{ id: "identity", name: "identity", status: "failed", details: ["invalid"] }],
    };
    expect(() => certifyDriverReport(failing)).toThrow("failing driver conformance report");
    expect(() => certifyDriverReport({ ...passingReport(), schema: "wrong" }))
      .toThrow("Invalid driver conformance report");
    expect(() => certifyDriverReport(null)).toThrow("Invalid driver conformance report");
  });

  it("refuses reports without a certifiable instrument identity", () => {
    expect(() => certifyDriverReport({
      ...passingReport(),
      driver: { ...passingReport().driver, instrument_id: null },
    })).toThrow("without an instrument_id and kind");
  });

  it("refuses skipped physical execution checks", () => {
    const report: DriverConformanceReport = {
      ...passingReport(),
      summary: { total: 2, passed: 1, failed: 0, skipped: 1 },
      checks: [
        ...passingReport().checks,
        {
          id: "execute:dispense",
          name: "execute vector dispense",
          status: "skipped",
          details: ["physical execution requires approval"],
        },
      ],
    };
    expect(() => certifyDriverReport(report)).toThrow("skipped physical checks");
  });

  it("allows skipped checks that are not physical execution checks", () => {
    const report: DriverConformanceReport = {
      ...passingReport(),
      summary: { total: 2, passed: 1, failed: 0, skipped: 1 },
      checks: [
        ...passingReport().checks,
        { id: "optional", name: "optional diagnostic", status: "skipped", details: ["not requested"] },
      ],
    };
    expect(certifyDriverReport(report).passed).toBe(true);
  });

  it("preserves explicit certification options", () => {
    const record = certifyDriverReport(passingReport(), {
      certification_id: "custom-certification",
      level: "supervised",
      issued_at: ISSUED_AT,
      valid_until: VALID_UNTIL,
      notes: "Supervised review",
    });
    expect(record).toMatchObject({
      certification_id: "custom-certification",
      level: "supervised",
      issued_at: ISSUED_AT,
      valid_until: VALID_UNTIL,
      notes: "Supervised review",
    });
  });

  it("rejects invalid levels and invalid explicit timestamp windows", () => {
    expect(() => certifyDriverReport(passingReport(), { level: "physical" } as never)).toThrow("Unknown driver certification level");
    expect(() => certifyDriverReport(passingReport(), { issued_at: VALID_UNTIL, valid_until: ISSUED_AT }))
      .toThrow("valid_until must be after issued_at");
  });
});

describe("driver registry", () => {
  it("creates deterministic registries with fixed default metadata", () => {
    const first = createDriverRegistry([certification()]);
    const second = createDriverRegistry([certification()]);
    expect(first).toEqual(second);
    expect(first.registry_id).toMatch(/^driver-registry-[a-f0-9]{64}$/);
    expect(first.updated_at).toBe(DEFAULT_DRIVER_REGISTRY_UPDATED_AT);
    expect(validateDriverRegistry(first)).toEqual([]);
  });

  it("preserves explicit registry metadata", () => {
    const registry = createDriverRegistry([certification()], {
      registry_id: "registry-1",
      updated_at: ISSUED_AT,
    });
    expect(registry.registry_id).toBe("registry-1");
    expect(registry.updated_at).toBe(ISSUED_AT);
  });

  it("rejects duplicate certification IDs", () => {
    const registry = {
      schema: DRIVER_REGISTRY_SCHEMA,
      registry_id: "registry-1",
      updated_at: ISSUED_AT,
      certifications: [certification(), certification({ conformance_report_sha256: "b".repeat(64) })],
    };
    expect(validateDriverRegistry(registry)).toContain("certification IDs must be unique");
    expect(() => createDriverRegistry(registry.certifications)).toThrow("certification IDs must be unique");
  });

  it("rejects duplicate driver/instrument/level combinations", () => {
    const registry = {
      schema: DRIVER_REGISTRY_SCHEMA,
      registry_id: "registry-1",
      updated_at: ISSUED_AT,
      certifications: [certification(), certification({ certification_id: "certification-2" })],
    };
    expect(validateDriverRegistry(registry)).toContain("driver/instrument/level combinations must be unique");
  });

  it("allows the same driver and instrument at different levels or on different instruments", () => {
    const registry = createDriverRegistry([
      certification(),
      certification({ certification_id: "certification-2", level: "simulated" }),
      certification({ certification_id: "certification-3", instrument_id: "reader-2" }),
    ]);
    expect(validateDriverRegistry(registry)).toEqual([]);
  });

  it("refuses malformed records and malformed registry options", () => {
    expect(() => createDriverRegistry([{ ...certification(), conformance_report_sha256: "bad" }])).toThrow("sha256");
    expect(() => createDriverRegistry([certification()], { registry_id: "" })).toThrow("registry_id");
    expect(() => createDriverRegistry([certification()], { updated_at: "bad" })).toThrow("updated_at");
  });
});

describe("verifyDriverRegistry", () => {
  it("returns a deterministic passing report with check counts", () => {
    const registry = createDriverRegistry([certification()]);
    const first = verifyDriverRegistry(registry);
    const second = verifyDriverRegistry(registry);
    expect(first).toEqual(second);
    expect(first).toMatchObject({
      schema: DRIVER_REGISTRY_VERIFICATION_SCHEMA,
      passed: true,
      counts: { total: 4, passed: 4, failed: 0 },
    });
    expect(first.checks.map((check) => check.status)).toEqual(["passed", "passed", "passed", "passed"]);
  });

  it("fails duplicate certification IDs without throwing", () => {
    const registry = {
      ...createDriverRegistry([certification()]),
      certifications: [
        certification(),
        certification({ conformance_report_sha256: "b".repeat(64), level: "simulated" }),
      ],
    };
    const result = verifyDriverRegistry(registry);
    expect(result.passed).toBe(false);
    expect(result.counts).toEqual({ total: 4, passed: 3, failed: 1 });
    expect(result.checks.find((check) => check.id === "certification_ids_unique")?.status).toBe("failed");
  });

  it("fails malformed certification records and their dependent uniqueness checks", () => {
    const registry = {
      ...createDriverRegistry([certification()]),
      certifications: [{ ...certification(), level: "unknown" }],
    };
    const result = verifyDriverRegistry(registry);
    expect(result.passed).toBe(false);
    expect(result.counts).toEqual({ total: 4, passed: 1, failed: 3 });
    expect(result.checks.find((check) => check.id === "certification_records")?.details.join(" "))
      .toContain("level is unknown");
  });

  it("returns failed checks for malformed registry shapes", () => {
    for (const malformed of [
      null,
      [],
      { ...createDriverRegistry([]), schema: "wrong" },
      { ...createDriverRegistry([]), updated_at: "bad" },
      { ...createDriverRegistry([]), certifications: {} },
    ]) {
      const result = verifyDriverRegistry(malformed);
      expect(result.passed).toBe(false);
      expect(result.counts.failed).toBeGreaterThan(0);
      expect(result.checks.every((check) => check.details.length > 0)).toBe(true);
    }
  });

  it("fails duplicate driver/instrument/level combinations", () => {
    const registry = {
      ...createDriverRegistry([certification()]),
      certifications: [certification(), certification({ certification_id: "certification-2" })],
    };
    const result = verifyDriverRegistry(registry);
    expect(result.passed).toBe(false);
    expect(result.checks.find((check) => check.id === "driver_instrument_levels_unique")?.status).toBe("failed");
  });
});
