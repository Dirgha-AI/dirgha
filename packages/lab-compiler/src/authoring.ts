/**
 * Deterministic compiler for protocol authoring v2 documents.
 *
 * Lowers typed parameters with units, preconditions, stop conditions, and
 * steps into the frozen protocol contract, compiles against a workcell, and
 * emits a canonical compiled plan bound by `plan_sha256`.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { createHash } from "node:crypto";
import {
  COMPILED_PROTOCOL_V2_SCHEMA,
  LAB_PROTOCOL_SCHEMA,
  QUANTITY_BASE_UNITS,
  QUANTITY_TYPES,
  toBaseUnit,
  validateProtocolAuthoring,
  type CompiledProtocolV2,
  type LabProtocol,
  type LabProtocolAuthoring,
  type LabProtocolStep,
  type LabWorkcell,
  type QuantityType,
} from "../../lab-contracts/src/index.js";
import { compileProtocol } from "./index.js";

type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };

export interface AuthoringCompilationResult {
  readonly ok: boolean;
  readonly plan: CompiledProtocolV2 | null;
  /** Canonical JSON serialization of the compiled plan (including plan_sha256). */
  readonly canonical_json: string | null;
  /** SHA-256 of the canonical plan excluding `plan_sha256` (matches `plan.plan_sha256`). */
  readonly sha256: string | null;
  readonly errors: readonly string[];
  readonly warnings: readonly string[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasOwn(record: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(record, key);
}

function canonicalize(value: unknown, path: string, ancestors: Set<object>): JsonValue {
  if (value === null || typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new Error(`${path} must contain only finite numbers`);
    return Object.is(value, -0) ? 0 : value;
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

function canonicalJson(value: unknown, path = "value"): string {
  return JSON.stringify(canonicalize(value, path, new Set()));
}

function sha256Hex(input: string): string {
  return createHash("sha256").update(input, "utf8").digest("hex");
}

function failure(errors: readonly string[], warnings: readonly string[] = []): AuthoringCompilationResult {
  return { ok: false, plan: null, canonical_json: null, sha256: null, errors: [...errors], warnings: [...warnings] };
}

function dedupe(values: readonly string[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const value of values) {
    if (seen.has(value)) continue;
    seen.add(value);
    result.push(value);
  }
  return result;
}

function resolveDeclaredValue(doc: LabProtocolAuthoring, name: string): JsonValue {
  const declaration = doc.parameters[name];
  if (declaration === undefined) throw new Error(`parameter "${name}" is not declared`);
  if ((QUANTITY_TYPES as readonly string[]).includes(declaration.type)) {
    const converted = toBaseUnit(declaration.type as QuantityType, declaration.value as number, declaration.unit as string);
    if (converted === null) throw new Error(`parameter "${name}" has an invalid unit`);
    return converted;
  }
  return canonicalize(declaration.value, `parameters.${name}.value`, new Set());
}

function resolveStepValue(doc: LabProtocolAuthoring, value: unknown, path: string): JsonValue {
  if (isRecord(value) && hasOwn(value, "$ref")) {
    const name = value.$ref as string;
    return resolveDeclaredValue(doc, name);
  }
  if (isRecord(value) && hasOwn(value, "$quantity")) {
    const quantity = value.$quantity as Record<string, unknown>;
    const converted = toBaseUnit(quantity.type as QuantityType, quantity.value as number, quantity.unit as string);
    if (converted === null) throw new Error(`${path} has an invalid quantity`);
    return converted;
  }
  return canonicalize(value, path, new Set());
}

function lowerAuthoring(doc: LabProtocolAuthoring): { protocol: LabProtocol; preconditions: string[] } {
  const resolvedParameters: Record<string, JsonValue> = {};
  for (const name of Object.keys(doc.parameters).sort()) {
    resolvedParameters[name] = resolveDeclaredValue(doc, name);
  }
  const preconditions = dedupe(doc.preconditions);
  const steps: LabProtocolStep[] = doc.steps.map((step) => {
    const parameters: Record<string, JsonValue> = {};
    for (const key of Object.keys(step.parameters).sort()) {
      parameters[key] = resolveStepValue(doc, step.parameters[key], `steps.${step.id}.parameters.${key}`);
    }
    const combinedPreconditions = dedupe([...preconditions, ...(step.preconditions ?? [])]);
    return {
      id: step.id,
      action: step.action,
      ...(step.instrument === undefined ? {} : { instrument: step.instrument }),
      parameters,
      ...(combinedPreconditions.length > 0 ? { preconditions: combinedPreconditions } : {}),
      ...(step.postconditions === undefined ? {} : { postconditions: [...step.postconditions] }),
      ...(step.max_duration_s === undefined ? {} : { max_duration_s: step.max_duration_s }),
      ...(step.hazard === undefined ? {} : { hazard: step.hazard }),
    };
  });
  const protocol: LabProtocol = {
    schema: LAB_PROTOCOL_SCHEMA,
    protocol_id: doc.protocol_id,
    version: doc.version,
    name: doc.name,
    steps,
    parameters: resolvedParameters,
    hazards: [...doc.hazards],
    stop_conditions: [...doc.stop_conditions],
    ...(doc.metadata === undefined ? {} : { metadata: doc.metadata }),
  };
  return { protocol, preconditions };
}

/**
 * Compile an authoring v2 document against a workcell. Never throws for
 * malformed input: invalid or ambiguous inputs fail closed with named errors.
 */
export function compileProtocolAuthoring(input: unknown, workcell: LabWorkcell): AuthoringCompilationResult {
  try {
    const validationErrors = validateProtocolAuthoring(input);
    if (validationErrors.length > 0) return failure(validationErrors);
    const doc = input as LabProtocolAuthoring;

    let authoringCanonical: string;
    try {
      authoringCanonical = canonicalJson(doc, "authoring");
    } catch (error) {
      return failure([`INVALID_AUTHORING_CONTENT: ${error instanceof Error ? error.message : String(error)}`]);
    }

    const { protocol: labProtocol, preconditions } = lowerAuthoring(doc);
    let protocolCanonical: string;
    try {
      protocolCanonical = canonicalJson(labProtocol, "protocol");
    } catch (error) {
      return failure([`INVALID_PROTOCOL_CONTENT: ${error instanceof Error ? error.message : String(error)}`]);
    }

    const compiled = compileProtocol(labProtocol, workcell);
    if (!compiled.ok || compiled.protocol === null) {
      return failure(compiled.errors, compiled.warnings);
    }

    const unsignedPlan = {
      schema: COMPILED_PROTOCOL_V2_SCHEMA,
      source: {
        protocol_id: doc.protocol_id,
        version: doc.version,
        authoring_sha256: sha256Hex(authoringCanonical),
        protocol_sha256: sha256Hex(protocolCanonical),
      },
      units: { ...QUANTITY_BASE_UNITS },
      preconditions: [...preconditions],
      stop_conditions: [...doc.stop_conditions],
      actions: compiled.protocol.actions,
      required_instruments: compiled.protocol.required_instruments,
      estimated_duration_s: compiled.protocol.estimated_duration_s,
      warnings: compiled.protocol.warnings,
    };
    const unsignedCanonical = canonicalJson(unsignedPlan, "plan");
    const planSha = sha256Hex(unsignedCanonical);
    const plan = { ...unsignedPlan, plan_sha256: planSha } as CompiledProtocolV2;
    const canonical_json = canonicalJson(plan, "plan");
    return {
      ok: true,
      plan,
      canonical_json,
      sha256: planSha,
      errors: [],
      warnings: [...compiled.warnings],
    };
  } catch (error) {
    return failure([`COMPILATION_FAILED: ${error instanceof Error ? error.message : String(error)}`]);
  }
}

/** Verify a compiled v2 plan's digest and required fields without trusting it. */
export function verifyCompiledProtocolV2(raw: unknown): { readonly ok: boolean; readonly errors: readonly string[] } {
  try {
    if (!isRecord(raw)) return { ok: false, errors: ["INVALID_PLAN: compiled plan must be an object"] };
    if (raw.schema !== COMPILED_PROTOCOL_V2_SCHEMA) {
      return { ok: false, errors: [`INVALID_PLAN: schema must be ${COMPILED_PROTOCOL_V2_SCHEMA}`] };
    }
    if (typeof raw.plan_sha256 !== "string" || !/^[a-f0-9]{64}$/.test(raw.plan_sha256)) {
      return { ok: false, errors: ["INVALID_PLAN: plan_sha256 must be lowercase sha256 hex"] };
    }
    const { plan_sha256: _planSha, ...unsigned } = raw;
    const expected = sha256Hex(canonicalJson(unsigned, "plan"));
    if (expected !== raw.plan_sha256) {
      return { ok: false, errors: ["PLAN_HASH_MISMATCH: plan_sha256 does not match canonical plan JSON"] };
    }
    return { ok: true, errors: [] };
  } catch (error) {
    return { ok: false, errors: [`INVALID_PLAN: ${error instanceof Error ? error.message : String(error)}`] };
  }
}
