/**
 * Reusable, fail-closed conformance checks for Dirgha Lab drivers.
 *
 * The suite never contacts hardware itself. It operates on an injected
 * `LabDriver`; physical actions are refused unless the capability is explicitly
 * simulated or the caller supplies both an approval reference and opt-in.
 */

import {
  validateCalibrationRecord,
  validateCapability,
  validateDriverExecuteResult,
  validateDriverHealth,
  validateDriverIdentity,
  validateDriverReadResult,
  type CompiledAction,
  type DriverHealth,
  type DriverIdentity,
  type LabCapability,
  type LabDriver,
} from "../../lab-contracts/src/index.js";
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
          const result = await driver.execute(action);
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
