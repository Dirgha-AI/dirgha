/**
 * Deterministic, fail-closed Dirgha Lab protocol compiler.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { createHash } from "node:crypto";
import {
  validateCapability,
  validateProtocol,
  validateWorkcell,
  type CompiledAction,
  type CompilationResult,
  type LabCapability,
  type LabCapabilityAction,
  type LabProtocol,
  type LabProtocolStep,
  type LabWorkcell,
} from "../../lab-contracts/src/index.js";

export * from "./authoring.js";

const DEFAULT_DURATION_S = 1;

type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };

interface ParameterLimit {
  min?: number;
  max?: number;
}

interface ResolvedAction {
  readonly action: LabCapabilityAction;
  readonly instrument: LabCapability;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function failure(errors: readonly string[], warnings: readonly string[] = []): CompilationResult {
  return { ok: false, protocol: null, errors: [...errors], warnings: [...warnings] };
}

/** Canonical JSON: sorted object keys, no undefined, and no non-JSON values. */
function canonicalize(value: unknown, path: string, ancestors: Set<object>): JsonValue {
  if (value === null || typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new Error(`${path} must contain only finite numbers`);
    return value;
  }
  if (typeof value !== "object") throw new Error(`${path} contains a non-JSON value`);
  if (ancestors.has(value)) throw new Error(`${path} must not contain cycles`);
  ancestors.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map((entry, index) => canonicalize(entry, `${path}[${index}]`, ancestors));
    }
    const record = value as Record<string, unknown>;
    const result: Record<string, JsonValue> = {};
    for (const key of Object.keys(record).sort()) {
      result[key] = canonicalize(record[key], `${path}.${key}`, ancestors);
    }
    return result;
  } finally {
    ancestors.delete(value);
  }
}

function namedValidationErrors(code: string, errors: readonly string[]): string[] {
  return errors.map((error) => `${code}: ${error}`);
}

function resolveAction(
  step: LabProtocolStep,
  instruments: readonly LabCapability[],
): { resolved?: ResolvedAction; error?: string } {
  const candidates = instruments
    .filter((instrument) => step.instrument === undefined || instrument.instrument_id === step.instrument)
    .flatMap((instrument) =>
      instrument.actions
        .filter((action) => action.name === step.action)
        .map((action) => ({ action, instrument })),
    );

  if (candidates.length === 0) {
    return step.instrument !== undefined && !instruments.some((instrument) => instrument.instrument_id === step.instrument)
      ? { error: `UNKNOWN_INSTRUMENT: step "${step.id}" names unknown instrument "${step.instrument}"` }
      : { error: `UNKNOWN_ACTION: step "${step.id}" requests unknown action "${step.action}"` };
  }
  if (candidates.length > 1) {
    const locations = candidates.map(({ instrument }) => `${instrument.instrument_id}:${step.action}`).sort().join(", ");
    return {
      error: `AMBIGUOUS_CAPABILITY: step "${step.id}" action "${step.action}" matches multiple capabilities (${locations})`,
    };
  }
  return { resolved: candidates[0] };
}

function validateParameters(
  step: LabProtocolStep,
  action: LabCapabilityAction,
  errors: string[],
): Readonly<Record<string, unknown>> | null {
  let parameters: Readonly<Record<string, unknown>>;
  try {
    const canonical = canonicalize(step.parameters, `step "${step.id}" parameters`, new Set());
    parameters = canonical as Record<string, JsonValue>;
  } catch (error) {
    errors.push(`INVALID_PARAMETERS: ${error instanceof Error ? error.message : String(error)}`);
    return null;
  }

  for (const name of Object.keys(action.parameters ?? {}).sort()) {
    const declaration = action.parameters?.[name];
    const declaredLimit = isRecord(declaration) && ("min" in declaration || "max" in declaration);
    const limit: ParameterLimit = {};
    if (declaredLimit) {
      for (const bound of ["min", "max"] as const) {
        const value = (declaration as Record<string, unknown>)[bound];
        if (value !== undefined) {
          if (typeof value !== "number" || !Number.isFinite(value)) {
            errors.push(`INVALID_PARAMETER_LIMIT: step "${step.id}" parameter "${name}" has a non-numeric ${bound}`);
          } else {
            limit[bound] = value;
          }
        }
      }
      if (limit.min !== undefined && limit.max !== undefined && limit.min > limit.max) {
        errors.push(`INVALID_PARAMETER_LIMIT: step "${step.id}" parameter "${name}" has min greater than max`);
      }
    }

    if (!Object.prototype.hasOwnProperty.call(parameters, name)) {
      errors.push(`MISSING_PARAMETER: step "${step.id}" is missing parameter "${name}" required by "${step.action}"`);
      continue;
    }
    if (!declaredLimit) continue;

    const value = parameters[name];
    if (typeof value !== "number" || !Number.isFinite(value)) {
      errors.push(`INVALID_PARAMETER: step "${step.id}" parameter "${name}" must be a finite number`);
      continue;
    }
    if (limit.min !== undefined && value < limit.min) {
      errors.push(`PARAMETER_OUT_OF_RANGE: step "${step.id}" parameter "${name}" is below minimum ${limit.min}`);
    }
    if (limit.max !== undefined && value > limit.max) {
      errors.push(`PARAMETER_OUT_OF_RANGE: step "${step.id}" parameter "${name}" is above maximum ${limit.max}`);
    }
  }
  return parameters;
}

/**
 * Compile a protocol against a workcell without executing hardware or throwing
 * on invalid input. Every declared parameter is required; `{ min, max }`
 * declarations additionally require a finite numeric value within those
 * inclusive bounds. Instrument omission permits only one exact action match.
 */
export function compileProtocol(protocol: LabProtocol, workcell: LabWorkcell): CompilationResult {
  try {
    const protocolErrors = validateProtocol(protocol);
    if (protocolErrors.length > 0) {
      return failure(namedValidationErrors("INVALID_PROTOCOL", protocolErrors));
    }

    const workcellErrors = validateWorkcell(workcell);
    if (workcellErrors.length > 0) {
      return failure(namedValidationErrors("INVALID_WORKCELL", workcellErrors));
    }

    const instrumentIds = new Set<string>();
    for (const [index, instrument] of workcell.instruments.entries()) {
      if (!isRecord(instrument)) {
        workcellErrors.push(`INVALID_CAPABILITY instruments[${index}]: capability must be an object`);
        continue;
      }
      const capabilityErrors = validateCapability(instrument);
      if (capabilityErrors.length > 0) {
        workcellErrors.push(...namedValidationErrors(`INVALID_CAPABILITY instruments[${index}]`, capabilityErrors));
      }
      if (instrumentIds.has(instrument.instrument_id)) {
        workcellErrors.push(`DUPLICATE_INSTRUMENT: instrument id "${instrument.instrument_id}" is not unique`);
      }
      instrumentIds.add(instrument.instrument_id);
    }
    if (workcellErrors.length > 0) return failure(namedValidationErrors("INVALID_WORKCELL", workcellErrors));

    let canonicalProtocol: JsonValue;
    try {
      canonicalProtocol = canonicalize(protocol, "protocol", new Set());
    } catch (error) {
      return failure([`INVALID_PROTOCOL_CONTENT: ${error instanceof Error ? error.message : String(error)}`]);
    }

    const errors: string[] = [];
    const warnings: string[] = [];
    const actions: CompiledAction[] = [];
    const requiredInstruments = new Set<string>();
    let estimatedDurationS = 0;

    for (const step of protocol.steps) {
      const { resolved, error } = resolveAction(step, workcell.instruments);
      if (error !== undefined || resolved === undefined) {
        errors.push(error ?? `UNKNOWN_ACTION: step "${step.id}" could not be resolved`);
        continue;
      }

      const { action, instrument } = resolved;
      if (action.effect === "physical" && action.risk === "low") {
        errors.push(`PHYSICAL_LOW_RISK: step "${step.id}" capability "${instrument.instrument_id}:${action.name}" is physical and low risk`);
      }

      const parameters = validateParameters(step, action, errors);
      if (parameters === null) continue;
      actions.push({
        id: step.id,
        capability: action.name,
        instrument_id: instrument.instrument_id,
        parameters,
        effect: action.effect,
        risk: action.risk,
        reversible: action.reversible,
        preconditions: [...(step.preconditions ?? [])],
        ...(step.max_duration_s === undefined ? {} : { max_duration_s: step.max_duration_s }),
      });
      requiredInstruments.add(instrument.instrument_id);
      estimatedDurationS += step.max_duration_s ?? DEFAULT_DURATION_S;
      if (step.max_duration_s === undefined) {
        warnings.push(`DEFAULT_DURATION: step "${step.id}" has no explicit max_duration_s; using ${DEFAULT_DURATION_S} second`);
      }
    }

    if (errors.length > 0) return failure(errors, warnings);
    return {
      ok: true,
      protocol: {
        schema: "dirgha.lab.compiled-protocol/1",
        source: {
          protocol_id: protocol.protocol_id,
          version: protocol.version,
          sha256: createHash("sha256").update(JSON.stringify(canonicalProtocol), "utf8").digest("hex"),
        },
        actions,
        required_instruments: [...requiredInstruments].sort(),
        estimated_duration_s: estimatedDurationS,
        warnings,
      },
      errors: [],
      warnings,
    };
  } catch (error) {
    // A malformed runtime value must not escape as an exception or permit execution.
    return failure([`COMPILATION_FAILED: ${error instanceof Error ? error.message : String(error)}`]);
  }
}
