/**
 * Reusable, fail-closed conformance checks for Dirgha Lab drivers.
 *
 * The suite never contacts hardware itself. It operates on an injected
 * `LabDriver`; physical actions are refused unless the capability is explicitly
 * simulated or the caller supplies both an approval reference and opt-in.
 */

import {
  DRIVER_MODES,
  validateCalibrationRecord,
  validateCapability,
  validateDriverExecuteResult,
  validateDriverHealth,
  validateDriverIdentity,
  validateDriverReadResult,
  type CompiledAction,
  type DriverHealth,
  type DriverIdentity,
  type DriverMode,
  type LabCapability,
  type LabDriver,
} from "../../lab-contracts/src/index.js";
import { sha256CanonicalJson } from "../../lab-evidence/src/canonical.js";
import {
  SimulatedLiquidHandler,
  SimulatedPlateReader,
} from "../../lab-drivers/src/index.js";

export const DRIVER_CONFORMANCE_SCHEMA = "dirgha.lab.driver-conformance/1" as const;

export interface DriverConformanceOptions {
  /** Optional action vectors executed after preflight checks pass. */
  readonly actions?: readonly CompiledAction[];
  /** Parameters passed to the driver's read method. */
  readonly readParameters?: Readonly<Record<string, unknown>>;
  /** Allow physical actions on a real instrument. Requires approvalRef. */
  readonly allowPhysicalExecution?: boolean;
  /** Human approval reference authorizing physical conformance actions. */
  readonly approvalRef?: string;
  /** Injectable clock for deterministic calibration checks. */
  readonly now?: () => Date;
}

export interface DriverConformanceCheck {
  readonly id: string;
  readonly name: string;
  readonly status: "passed" | "failed" | "skipped";
  readonly details: readonly string[];
}

export interface DriverConformanceReport {
  readonly schema: typeof DRIVER_CONFORMANCE_SCHEMA;
  readonly driver: {
    readonly name: string;
    readonly mode: string;
    readonly instrument_id: string | null;
    readonly kind: string | null;
  };
  readonly passed: boolean;
  readonly summary: {
    readonly total: number;
    readonly passed: number;
    readonly failed: number;
    readonly skipped: number;
  };
  readonly checks: readonly DriverConformanceCheck[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function resultErrors(value: unknown, instrumentId: string, kind: "read" | "execute"): string[] {
  const errors = kind === "read" ? validateDriverReadResult(value) : validateDriverExecuteResult(value);
  if (isRecord(value) && Array.isArray(value.observations)) {
    value.observations.forEach((observation, index) => {
      if (isRecord(observation) && observation.instrument_id !== instrumentId) {
        errors.push(`observations[${index}].instrument_id must match the driver`);
      }
    });
  }
  return errors;
}

function actionErrors(action: CompiledAction, capability: LabCapability): string[] {
  if (!isRecord(action)) return ["action must be an object"];
  const errors: string[] = [];
  if (!isNonEmptyString(action.id)) errors.push("action.id must be a non-empty string");
  if (action.instrument_id !== capability.instrument_id) errors.push("action.instrument_id must match the capability");
  if (!isNonEmptyString(action.capability)) errors.push("action.capability must be a non-empty string");
  if (!isRecord(action.parameters)) errors.push("action.parameters must be an object");
  if (!Array.isArray(action.preconditions) || !action.preconditions.every(isNonEmptyString)) errors.push("action.preconditions must be a string array");
  const declared = capability.actions.find((entry) => entry.name === action.capability);
  if (declared === undefined) errors.push(`action.capability ${String(action.capability)} is not declared`);
  else {
    if (action.effect !== declared.effect) errors.push(`action.effect must be ${declared.effect}`);
    if (action.risk !== declared.risk) errors.push(`action.risk must be ${declared.risk}`);
    if (action.reversible !== declared.reversible) errors.push(`action.reversible must be ${declared.reversible}`);
  }
  return errors;
}

function finalizeReport(
  driver: LabDriver,
  identity: DriverIdentity | null,
  capability: LabCapability | null,
  checks: DriverConformanceCheck[],
): DriverConformanceReport {
  const summary = {
    total: checks.length,
    passed: checks.filter((check) => check.status === "passed").length,
    failed: checks.filter((check) => check.status === "failed").length,
    skipped: checks.filter((check) => check.status === "skipped").length,
  };
  return {
    schema: DRIVER_CONFORMANCE_SCHEMA,
    driver: {
      name: driver.name,
      mode: driver.mode,
      instrument_id: identity?.instrument_id ?? capability?.instrument_id ?? null,
      kind: identity?.kind ?? capability?.kind ?? null,
    },
    passed: summary.failed === 0,
    summary,
    checks,
  };
}

/**
 * Run the standard driver conformance suite. Preflight failures prevent read
 * and execute calls. `stop()` is always attempted, including on failure.
 */
export async function runDriverConformance(
  driver: LabDriver,
  options: DriverConformanceOptions = {},
): Promise<DriverConformanceReport> {
  const checks: DriverConformanceCheck[] = [];
  const now = options.now ?? (() => new Date());
  let identity: DriverIdentity | null = null;
  let capability: LabCapability | null = null;
  let health: DriverHealth | null = null;
  let preflightPassed = false;

  const add = (id: string, name: string, status: DriverConformanceCheck["status"], details: readonly string[] = []): void => {
    checks.push({ id, name, status, details });
  };

  try {
    try {
      identity = await driver.identify();
      const errors = validateDriverIdentity(identity);
      add("identity", "driver identity satisfies the frozen contract", errors.length === 0 ? "passed" : "failed", errors.length === 0 ? [identity.instrument_id, identity.kind] : errors);
    } catch (error) {
      add("identity", "driver identity satisfies the frozen contract", "failed", [errorMessage(error)]);
    }

    try {
      health = await driver.health();
      const errors = validateDriverHealth(health);
      if (errors.length === 0 && health.state !== "healthy") errors.push(`driver health is ${health.state}; conformance requires healthy`);
      add("health", "driver health is valid and healthy", errors.length === 0 ? "passed" : "failed", errors.length === 0 ? [health.message] : errors);
    } catch (error) {
      add("health", "driver health is valid and healthy", "failed", [errorMessage(error)]);
    }

    try {
      capability = driver.capabilities();
      const errors = validateCapability(capability);
      if (errors.length === 0) {
        const names = capability.actions.map((action) => action.name);
        if (new Set(names).size !== names.length) errors.push("capability action names must be unique");
        if (capability.health !== "healthy") errors.push(`capability health is ${capability.health}; conformance requires healthy`);
        if (identity !== null) {
          if (capability.instrument_id !== identity.instrument_id) errors.push("capability instrument_id does not match driver identity");
          if (capability.kind !== identity.kind) errors.push("capability kind does not match driver identity");
        }
      }
      add("capabilities", "capability manifest is valid and consistent", errors.length === 0 ? "passed" : "failed", errors.length === 0 ? [`${capability.actions.length} action(s) declared`] : errors);
    } catch (error) {
      add("capabilities", "capability manifest is valid and consistent", "failed", [errorMessage(error)]);
    }

    try {
      const calibration = await driver.calibration();
      const errors = validateCalibrationRecord(calibration);
      if (errors.length === 0) {
        if (calibration.status !== "valid") errors.push(`calibration status is ${calibration.status}; conformance requires valid`);
        if (identity !== null && calibration.instrument_id !== identity.instrument_id) errors.push("calibration instrument_id does not match driver identity");
        if (calibration.valid_until === undefined) errors.push("calibration valid_until is required for conformance");
        else if (Date.parse(calibration.valid_until) <= now().getTime()) errors.push("calibration has expired");
      }
      add("calibration", "calibration is valid, current and attributable", errors.length === 0 ? "passed" : "failed", errors.length === 0 ? [calibration.valid_until ?? "valid"] : errors);
    } catch (error) {
      add("calibration", "calibration is valid, current and attributable", "failed", [errorMessage(error)]);
    }

    preflightPassed = checks.slice(0, 4).every((check) => check.status === "passed");
    if (!preflightPassed) {
      add("read", "driver read result satisfies the frozen contract", "skipped", ["preflight checks did not all pass"]);
      for (const [index, action] of (options.actions ?? []).entries()) {
        add(`execute:${action?.id ?? index}`, `execute vector ${action?.id ?? index}`, "skipped", ["preflight checks did not all pass"]);
      }
    } else {
      try {
        const result = await driver.read(options.readParameters);
        const errors = resultErrors(result, identity!.instrument_id, "read");
        add("read", "driver read result satisfies the frozen contract", errors.length === 0 ? "passed" : "failed", errors.length === 0 ? [`${result.observations.length} observation(s)`, `${result.artifacts.length} artifact(s)`] : errors);
      } catch (error) {
        add("read", "driver read result satisfies the frozen contract", "failed", [errorMessage(error)]);
      }

      for (const [index, action] of (options.actions ?? []).entries()) {
        const id = `execute:${action?.id ?? index}`;
        const name = `execute vector ${action?.id ?? index}`;
        const errors = actionErrors(action, capability!);
        if (errors.length > 0) {
          add(id, name, "failed", errors);
          continue;
        }
        if (action.effect === "physical" && capability!.provenance !== "simulated") {
          const approved = options.allowPhysicalExecution === true && isNonEmptyString(options.approvalRef);
          if (!approved) {
            add(id, name, "skipped", ["physical execution requires allowPhysicalExecution and approvalRef"]);
            continue;
          }
        }
        try {
          const context = action.effect === "physical" && isNonEmptyString(options.approvalRef)
            ? { approval_ref: options.approvalRef }
            : undefined;
          const result = await driver.execute(action, context);
          const resultProblems = resultErrors(result, identity!.instrument_id, "execute");
          if (result.status !== "succeeded") resultProblems.push(`execute status is ${result.status}; expected succeeded`);
          add(id, name, resultProblems.length === 0 ? "passed" : "failed", resultProblems.length === 0 ? [`${result.observations.length} observation(s)`, `${result.artifacts.length} artifact(s)`] : resultProblems);
        } catch (error) {
          add(id, name, "failed", [errorMessage(error)]);
        }
      }
    }
  } finally {
    try {
      await driver.stop();
      add("stop", "driver stop completes", "passed");
    } catch (error) {
      add("stop", "driver stop completes", "failed", [errorMessage(error)]);
    }
  }

  return finalizeReport(driver, identity, capability, checks);
}

export type SimulatedConformanceDriver = "simulated-liquid-handler" | "simulated-plate-reader";

/** Run deterministic conformance vectors against the built-in simulators. */
export async function runSimulatedDriverConformance(
  kind: SimulatedConformanceDriver,
): Promise<DriverConformanceReport> {
  const now = new Date("2026-01-01T00:00:00.000Z");
  const clock = () => new Date(now);
  if (kind === "simulated-liquid-handler") {
    const driver = new SimulatedLiquidHandler({ instrument_id: "conformance-liquid-handler", clock });
    return runDriverConformance(driver, {
      now: clock,
      actions: [{
        id: "conformance-dispense",
        capability: "dispense",
        instrument_id: "conformance-liquid-handler",
        parameters: { sample_id: "conformance-sample", volume_ul: 10 },
        effect: "physical",
        risk: "moderate",
        reversible: false,
        preconditions: ["simulated instrument only"],
      }],
    });
  }
  if (kind === "simulated-plate-reader") {
    const driver = new SimulatedPlateReader({ instrument_id: "conformance-plate-reader", clock });
    return runDriverConformance(driver, {
      now: clock,
      readParameters: { sample_id: "conformance-sample", experiment_id: "conformance-experiment", tm_c: 42, replicate: 1 },
      actions: [{
        id: "conformance-measure",
        capability: "measure",
        instrument_id: "conformance-plate-reader",
        parameters: { sample_id: "conformance-sample", experiment_id: "conformance-experiment", tm_c: 42, replicate: 2 },
        effect: "read",
        risk: "low",
        reversible: true,
        preconditions: ["simulated instrument only"],
      }],
    });
  }
  throw new TypeError(`Unknown simulated driver: ${String(kind)}`);
}

export function validateDriverConformanceReport(raw: unknown): string[] {
  if (!isRecord(raw)) return ["report must be an object"];
  const errors: string[] = [];
  if (raw.schema !== DRIVER_CONFORMANCE_SCHEMA) errors.push(`schema must be ${DRIVER_CONFORMANCE_SCHEMA}`);
  if (!isRecord(raw.driver)) errors.push("driver must be an object");
  else {
    if (!isNonEmptyString(raw.driver.name)) errors.push("driver.name must be a non-empty string");
    if (!isNonEmptyString(raw.driver.mode)) errors.push("driver.mode must be a non-empty string");
    for (const field of ["instrument_id", "kind"] as const) {
      if (raw.driver[field] !== null && !isNonEmptyString(raw.driver[field])) errors.push(`driver.${field} must be a non-empty string or null`);
    }
  }
  if (typeof raw.passed !== "boolean") errors.push("passed must be a boolean");
  if (!isRecord(raw.summary)) errors.push("summary must be an object");
  else for (const field of ["total", "passed", "failed", "skipped"] as const) {
    if (typeof raw.summary[field] !== "number" || !Number.isInteger(raw.summary[field]) || raw.summary[field] < 0) errors.push(`summary.${field} must be a non-negative integer`);
  }
  if (!Array.isArray(raw.checks)) errors.push("checks must be an array");
  else raw.checks.forEach((check, index) => {
    if (!isRecord(check)) { errors.push(`checks[${index}] must be an object`); return; }
    if (!isNonEmptyString(check.id)) errors.push(`checks[${index}].id must be a non-empty string`);
    if (!isNonEmptyString(check.name)) errors.push(`checks[${index}].name must be a non-empty string`);
    if (!["passed", "failed", "skipped"].includes(String(check.status))) errors.push(`checks[${index}].status is unknown`);
    if (!Array.isArray(check.details) || !check.details.every(isNonEmptyString)) errors.push(`checks[${index}].details must be a string array`);
  });
  if (errors.length === 0 && isRecord(raw.summary) && Array.isArray(raw.checks)) {
    const failed = raw.checks.filter((check) => isRecord(check) && check.status === "failed").length;
    const passed = raw.checks.filter((check) => isRecord(check) && check.status === "passed").length;
    const skipped = raw.checks.filter((check) => isRecord(check) && check.status === "skipped").length;
    const ids = raw.checks.map((check) => isRecord(check) ? check.id : null);
    if (new Set(ids).size !== ids.length) errors.push("check ids must be unique");
    if (raw.passed !== (failed === 0)) errors.push("passed must match check statuses");
    if (raw.summary.total !== raw.checks.length) errors.push("summary.total must match checks length");
    if (raw.summary.passed !== passed) errors.push("summary.passed must match check statuses");
    if (raw.summary.failed !== failed) errors.push("summary.failed must match check statuses");
    if (raw.summary.skipped !== skipped) errors.push("summary.skipped must match check statuses");
  }
  return errors;
}

export const DRIVER_CERTIFICATION_SCHEMA = "dirgha.lab.driver-certification/1" as const;
export const DRIVER_REGISTRY_SCHEMA = "dirgha.lab.driver-registry/1" as const;
export const DRIVER_REGISTRY_VERIFICATION_SCHEMA = "dirgha.lab.driver-registry-verification/1" as const;
export const DRIVER_CERTIFICATION_LEVELS = ["contract", "simulated", "supervised"] as const;
export type DriverCertificationLevel = (typeof DRIVER_CERTIFICATION_LEVELS)[number];

/** Fixed defaults keep generated certification artifacts reproducible. */
export const DEFAULT_DRIVER_CERTIFICATION_ISSUED_AT = "1970-01-01T00:00:00.000Z" as const;
export const DEFAULT_DRIVER_CERTIFICATION_VALID_UNTIL = "1970-01-02T00:00:00.000Z" as const;
export const DEFAULT_DRIVER_REGISTRY_UPDATED_AT = "1970-01-01T00:00:00.000Z" as const;

export interface DriverCertificationRecord {
  readonly schema: typeof DRIVER_CERTIFICATION_SCHEMA;
  readonly certification_id: string;
  readonly driver_name: string;
  readonly instrument_id: string;
  readonly kind: string;
  readonly mode: DriverMode;
  readonly conformance_report_sha256: string;
  readonly level: DriverCertificationLevel;
  readonly issued_at: string;
  readonly valid_until: string;
  readonly notes?: string;
  /** Snapshot of the passing conformance report's summary. */
  readonly report_summary: DriverConformanceReport["summary"];
  readonly passed: true;
}

export interface CertifyDriverReportOptions {
  readonly level?: DriverCertificationLevel;
  readonly issued_at?: string;
  readonly valid_until?: string;
  readonly certification_id?: string;
  readonly notes?: string;
}

export interface DriverRegistry {
  readonly schema: typeof DRIVER_REGISTRY_SCHEMA;
  readonly registry_id: string;
  readonly updated_at: string;
  readonly certifications: readonly DriverCertificationRecord[];
}

export interface CreateDriverRegistryOptions {
  readonly registry_id?: string;
  readonly updated_at?: string;
}

export interface DriverRegistryVerificationCheck {
  readonly id: string;
  readonly name: string;
  readonly status: "passed" | "failed";
  readonly details: readonly string[];
}

export interface DriverRegistryVerificationReport {
  readonly schema: typeof DRIVER_REGISTRY_VERIFICATION_SCHEMA;
  readonly passed: boolean;
  readonly counts: {
    readonly total: number;
    readonly passed: number;
    readonly failed: number;
  };
  readonly checks: readonly DriverRegistryVerificationCheck[];
}

function isTimestamp(value: unknown): value is string {
  return isNonEmptyString(value) && !Number.isNaN(Date.parse(value));
}

function isSha256(value: unknown): value is string {
  return typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
}

function validateReportSummary(raw: unknown, errors: string[]): void {
  if (!isRecord(raw)) {
    errors.push("report_summary must be an object");
    return;
  }
  for (const field of ["total", "passed", "failed", "skipped"] as const) {
    if (typeof raw[field] !== "number" || !Number.isInteger(raw[field]) || raw[field] < 0) {
      errors.push(`report_summary.${field} must be a non-negative integer`);
    }
  }
  if (
    typeof raw.total === "number" && Number.isInteger(raw.total) &&
    typeof raw.passed === "number" && Number.isInteger(raw.passed) &&
    typeof raw.failed === "number" && Number.isInteger(raw.failed) &&
    typeof raw.skipped === "number" && Number.isInteger(raw.skipped)
  ) {
    if (raw.total !== raw.passed + raw.failed + raw.skipped) {
      errors.push("report_summary counts must add up to report_summary.total");
    }
    if (raw.failed !== 0) errors.push("report_summary.failed must be 0 for a certification");
  }
}

/** Validate a certified-driver record without trusting its claimed report hash. */
export function validateDriverCertificationRecord(raw: unknown): string[] {
  if (!isRecord(raw)) return ["driver certification record must be an object"];
  const errors: string[] = [];
  if (raw.schema !== DRIVER_CERTIFICATION_SCHEMA) errors.push(`schema must be ${DRIVER_CERTIFICATION_SCHEMA}`);
  for (const field of ["certification_id", "driver_name", "instrument_id", "kind"] as const) {
    if (!isNonEmptyString(raw[field])) errors.push(`${field} must be a non-empty string`);
  }
  if (!(DRIVER_MODES as readonly unknown[]).includes(raw.mode)) errors.push("mode is unknown");
  if (!(DRIVER_CERTIFICATION_LEVELS as readonly unknown[]).includes(raw.level)) errors.push("level is unknown");
  if (!isSha256(raw.conformance_report_sha256)) errors.push("conformance_report_sha256 must be lowercase sha256 hex");
  if (!isTimestamp(raw.issued_at)) errors.push("issued_at must be an ISO timestamp");
  if (!isTimestamp(raw.valid_until)) errors.push("valid_until must be an ISO timestamp");
  if (isTimestamp(raw.issued_at) && isTimestamp(raw.valid_until) && Date.parse(raw.valid_until) <= Date.parse(raw.issued_at)) {
    errors.push("valid_until must be after issued_at");
  }
  if (raw.notes !== undefined && !isNonEmptyString(raw.notes)) errors.push("notes must be a non-empty string");
  if (raw.passed !== true) errors.push("passed must be true for a certification");
  validateReportSummary(raw.report_summary, errors);
  return errors;
}

/**
 * Certify a valid, passing conformance report. The digest covers the complete
 * report as strict canonical JSON, so object-key insertion order is irrelevant.
 */
export function certifyDriverReport(
  report: unknown,
  options: CertifyDriverReportOptions = {},
): DriverCertificationRecord {
  const reportErrors = validateDriverConformanceReport(report);
  if (reportErrors.length > 0) throw new TypeError(`Invalid driver conformance report: ${reportErrors.join("; ")}`);
  const validReport = report as DriverConformanceReport;
  if (!validReport.passed) throw new Error("Cannot certify a failing driver conformance report");
  if (validReport.driver.instrument_id === null || validReport.driver.kind === null) {
    throw new Error("Cannot certify a report without an instrument_id and kind");
  }

  const skippedPhysicalChecks = validReport.checks.filter((check) =>
    check.status === "skipped" && (
      /^execute:/.test(check.id) ||
      /physical/i.test(check.name) ||
      check.details.some((detail) => /physical/i.test(detail))
    )
  );
  if (skippedPhysicalChecks.length > 0) {
    throw new Error(`Cannot certify a report with skipped physical checks: ${skippedPhysicalChecks.map((check) => check.id).join(", ")}`);
  }

  const level = options.level ?? "contract";
  if (!(DRIVER_CERTIFICATION_LEVELS as readonly unknown[]).includes(level)) {
    throw new TypeError(`Unknown driver certification level: ${String(level)}`);
  }

  let reportSha256: string;
  let defaultCertificationId: string;
  try {
    reportSha256 = sha256CanonicalJson(validReport, "driver conformance report");
    defaultCertificationId = `driver-certification-${sha256CanonicalJson({
      conformance_report_sha256: reportSha256,
      level,
    }, "driver certification identity")}`;
  } catch (error) {
    throw new TypeError(`Driver conformance report must be canonical JSON: ${errorMessage(error)}`);
  }

  const record: DriverCertificationRecord = {
    schema: DRIVER_CERTIFICATION_SCHEMA,
    certification_id: options.certification_id ?? defaultCertificationId,
    driver_name: validReport.driver.name,
    instrument_id: validReport.driver.instrument_id,
    kind: validReport.driver.kind,
    mode: validReport.driver.mode as DriverMode,
    conformance_report_sha256: reportSha256,
    level,
    issued_at: options.issued_at ?? DEFAULT_DRIVER_CERTIFICATION_ISSUED_AT,
    valid_until: options.valid_until ?? DEFAULT_DRIVER_CERTIFICATION_VALID_UNTIL,
    ...(options.notes === undefined ? {} : { notes: options.notes }),
    report_summary: {
      total: validReport.summary.total,
      passed: validReport.summary.passed,
      failed: validReport.summary.failed,
      skipped: validReport.summary.skipped,
    },
    passed: true,
  };
  const errors = validateDriverCertificationRecord(record);
  if (errors.length > 0) throw new TypeError(`Invalid driver certification record: ${errors.join("; ")}`);
  return record;
}

/** Validate registry structure, every certification, and both uniqueness rules. */
export function validateDriverRegistry(raw: unknown): string[] {
  if (!isRecord(raw)) return ["driver registry must be an object"];
  const errors: string[] = [];
  if (raw.schema !== DRIVER_REGISTRY_SCHEMA) errors.push(`schema must be ${DRIVER_REGISTRY_SCHEMA}`);
  if (!isNonEmptyString(raw.registry_id)) errors.push("registry_id must be a non-empty string");
  if (!isTimestamp(raw.updated_at)) errors.push("updated_at must be an ISO timestamp");
  if (!Array.isArray(raw.certifications)) {
    errors.push("certifications must be an array");
    return errors;
  }

  const certificationIds = new Set<string>();
  const driverInstrumentLevels = new Set<string>();
  raw.certifications.forEach((record, index) => {
    const recordErrors = validateDriverCertificationRecord(record);
    errors.push(...recordErrors.map((error) => `certifications[${index}]: ${error}`));
    if (!isRecord(record)) return;

    if (isNonEmptyString(record.certification_id)) {
      if (certificationIds.has(record.certification_id)) errors.push("certification IDs must be unique");
      else certificationIds.add(record.certification_id);
    }
    if (
      isNonEmptyString(record.driver_name) &&
      isNonEmptyString(record.instrument_id) &&
      isNonEmptyString(record.level)
    ) {
      const key = JSON.stringify([record.driver_name, record.instrument_id, record.level]);
      if (driverInstrumentLevels.has(key)) errors.push("driver/instrument/level combinations must be unique");
      else driverInstrumentLevels.add(key);
    }
  });
  return errors;
}

/** Create a registry only after all records and uniqueness constraints pass. */
export function createDriverRegistry(
  records: readonly DriverCertificationRecord[],
  options: CreateDriverRegistryOptions = {},
): DriverRegistry {
  if (!Array.isArray(records)) throw new TypeError("certifications must be an array");
  const preliminary: DriverRegistry = {
    schema: DRIVER_REGISTRY_SCHEMA,
    registry_id: options.registry_id ?? "driver-registry",
    updated_at: options.updated_at ?? DEFAULT_DRIVER_REGISTRY_UPDATED_AT,
    certifications: records,
  };
  const errors = validateDriverRegistry(preliminary);
  if (errors.length > 0) throw new TypeError(`Invalid driver registry: ${errors.join("; ")}`);

  let registryId = options.registry_id;
  if (registryId === undefined) {
    try {
      registryId = `driver-registry-${sha256CanonicalJson(records, "driver certifications")}`;
    } catch (error) {
      throw new TypeError(`Driver certifications must be canonical JSON: ${errorMessage(error)}`);
    }
  }
  const registry: DriverRegistry = { ...preliminary, registry_id: registryId };
  const finalErrors = validateDriverRegistry(registry);
  if (finalErrors.length > 0) throw new TypeError(`Invalid driver registry: ${finalErrors.join("; ")}`);
  return registry;
}

function registryVerificationCheck(
  id: string,
  name: string,
  passed: boolean,
  details: readonly string[],
): DriverRegistryVerificationCheck {
  return { id, name, status: passed ? "passed" : "failed", details };
}

/** Verify a registry without throwing; malformed input is a failed check set. */
export function verifyDriverRegistry(raw: unknown): DriverRegistryVerificationReport {
  const errors = validateDriverRegistry(raw);
  const registry = isRecord(raw) ? raw : null;
  const records = registry !== null && Array.isArray(registry.certifications) ? registry.certifications : null;
  const structureErrors = errors.filter((error) =>
    !error.startsWith("certifications[") &&
    error !== "certification IDs must be unique" &&
    error !== "driver/instrument/level combinations must be unique"
  );
  const recordErrors = errors.filter((error) => error.startsWith("certifications["));
  const duplicateIdError = errors.includes("certification IDs must be unique");
  const duplicateTupleError = errors.includes("driver/instrument/level combinations must be unique");
  const recordsValid = records !== null && records.every((record) => validateDriverCertificationRecord(record).length === 0);

  const checks: DriverRegistryVerificationCheck[] = [
    registryVerificationCheck(
      "structure",
      "registry structure is valid",
      structureErrors.length === 0,
      structureErrors.length === 0 ? ["schema, registry_id, updated_at and certifications are valid"] : structureErrors,
    ),
    registryVerificationCheck(
      "certification_records",
      "certification records are valid",
      recordsValid,
      records === null
        ? ["certifications could not be checked because the registry is malformed"]
        : recordErrors.length === 0
          ? [`${records.length} certification record(s) valid`]
          : recordErrors,
    ),
    registryVerificationCheck(
      "certification_ids_unique",
      "certification IDs are unique",
      recordsValid && !duplicateIdError,
      !recordsValid
        ? ["uniqueness cannot be verified while certification records are invalid"]
        : duplicateIdError
          ? ["certification IDs must be unique"]
          : ["certification IDs are unique"],
    ),
    registryVerificationCheck(
      "driver_instrument_levels_unique",
      "driver/instrument/level combinations are unique",
      recordsValid && !duplicateTupleError,
      !recordsValid
        ? ["uniqueness cannot be verified while certification records are invalid"]
        : duplicateTupleError
          ? ["driver/instrument/level combinations must be unique"]
          : ["driver/instrument/level combinations are unique"],
    ),
  ];
  const passed = checks.filter((check) => check.status === "passed").length;
  const failed = checks.length - passed;
  return {
    schema: DRIVER_REGISTRY_VERIFICATION_SCHEMA,
    passed: failed === 0,
    counts: { total: checks.length, passed, failed },
    checks,
  };
}
