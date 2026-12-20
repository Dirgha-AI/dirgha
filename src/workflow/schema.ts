/**
 * Runtime validation for workflow/step contracts (MO1).
 *
 * The built-in validator is dependency-free and closed: unknown input keys,
 * missing required fields, wrong primitive types and non-JSON values are
 * rejected before a step runs. Workflow definitions are validated eagerly,
 * including duplicate ids, unknown dependencies and dependency cycles.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { canonicalizeJcs, sha256Hex } from "../evidence/canonical.js";
import { WorkflowValidationError } from "./errors.js";
import type {
  FieldSpec,
  FieldType,
  JsonObject,
  JsonValue,
  StepDefinition,
  StepInputSchema,
  StepOutputSchema,
  WorkflowDefinition,
} from "./types.js";

const FIELD_TYPES: readonly FieldType[] = [
  "string",
  "number",
  "boolean",
  "object",
  "array",
  "json",
];

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

export function isJsonValue(value: unknown, seen = new WeakSet<object>()): value is JsonValue {
  if (value === null) return true;
  const type = typeof value;
  if (type === "string" || type === "boolean") return true;
  if (type === "number") return Number.isFinite(value as number);
  if (type !== "object") return false;
  const object = value as object;
  if (seen.has(object)) return false;
  seen.add(object);
  try {
    if (Array.isArray(value)) {
      return value.every((item) => isJsonValue(item, seen));
    }
    if (!isPlainObject(value)) return false;
    return Object.values(value).every((item) => isJsonValue(item, seen));
  } finally {
    seen.delete(object);
  }
}

export function assertJsonObject(value: unknown, label: string): asserts value is JsonObject {
  if (!isPlainObject(value) || !isJsonValue(value)) {
    throw new WorkflowValidationError(`${label} must be a JSON-serializable object`);
  }
}

function validateFieldSpec(name: string, spec: unknown, label: string): string[] {
  const errors: string[] = [];
  if (!isPlainObject(spec)) {
    return [`${label}.${name} must be a field spec object`];
  }
  if (typeof spec.type !== "string" || !(FIELD_TYPES as readonly string[]).includes(spec.type)) {
    errors.push(`${label}.${name}.type must be one of ${FIELD_TYPES.join(", ")}`);
  }
  if (spec.required !== undefined && typeof spec.required !== "boolean") {
    errors.push(`${label}.${name}.required must be a boolean`);
  }
  if (spec.description !== undefined && typeof spec.description !== "string") {
    errors.push(`${label}.${name}.description must be a string`);
  }
  if (spec.enum !== undefined) {
    if (!Array.isArray(spec.enum) || spec.enum.length === 0) {
      errors.push(`${label}.${name}.enum must be a non-empty array of primitive values`);
    } else {
      for (const item of spec.enum) {
        if (
          item !== null &&
          typeof item !== "string" &&
          typeof item !== "number" &&
          typeof item !== "boolean"
        ) {
          errors.push(`${label}.${name}.enum entries must be string, number, boolean or null`);
          break;
        }
        if (typeof item === "number" && !Number.isFinite(item)) {
          errors.push(`${label}.${name}.enum numbers must be finite`);
          break;
        }
      }
    }
  }
  return errors;
}

function validateSchemaShape(
  schema: unknown,
  label: string,
): { errors: string[]; schema: StepInputSchema | StepOutputSchema } {
  if (!isPlainObject(schema)) {
    return { errors: [`${label} must be an object of field specs`], schema: {} };
  }
  const errors: string[] = [];
  for (const [name, spec] of Object.entries(schema)) {
    if (!name.trim()) {
      errors.push(`${label} contains an empty field name`);
      continue;
    }
    errors.push(...validateFieldSpec(name, spec, label));
  }
  return { errors, schema: schema as StepInputSchema };
}

function checkFieldValue(name: string, spec: FieldSpec, value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (spec.enum && !spec.enum.some((allowed) => Object.is(allowed, value))) {
    return `field "${name}" must be one of the declared enum values`;
  }
  switch (spec.type) {
    case "string":
      return typeof value === "string" ? undefined : `field "${name}" must be a string`;
    case "number":
      return typeof value === "number" && Number.isFinite(value)
        ? undefined
        : `field "${name}" must be a finite number`;
    case "boolean":
      return typeof value === "boolean" ? undefined : `field "${name}" must be a boolean`;
    case "object":
      return isPlainObject(value) && isJsonValue(value)
        ? undefined
        : `field "${name}" must be a JSON object`;
    case "array":
      return Array.isArray(value) && isJsonValue(value)
        ? undefined
        : `field "${name}" must be a JSON array`;
    case "json":
      return isJsonValue(value) ? undefined : `field "${name}" must be a JSON value`;
  }
}

/**
 * Validate a value against a step input/output schema. Declared fields are
 * required unless `required: false`; undeclared keys are rejected.
 */
export function schemaErrors(
  value: unknown,
  schema: StepInputSchema | StepOutputSchema,
  label: string,
): string[] {
  if (!isPlainObject(value)) return [`${label} must be a JSON object`];
  const errors: string[] = [];
  for (const [name, spec] of Object.entries(schema)) {
    const fieldValue = value[name];
    if (fieldValue === undefined) {
      if (spec.required !== false) {
        errors.push(`${label}.${name} is required`);
      }
      continue;
    }
    const error = checkFieldValue(name, spec, fieldValue);
    if (error) errors.push(`${label}.${error}`);
  }
  for (const name of Object.keys(value)) {
    if (!(name in schema)) {
      errors.push(`${label}.${name} is not declared in the schema`);
    }
  }
  if (errors.length === 0 && !isJsonValue(value)) {
    errors.push(`${label} must be JSON-serializable`);
  }
  return errors;
}

export function validateStepInput(
  stepId: string,
  schema: StepInputSchema,
  value: unknown,
): asserts value is JsonObject {
  const errors = schemaErrors(value, schema, `step "${stepId}" input`);
  if (errors.length > 0) {
    throw new WorkflowValidationError(errors.join("; "));
  }
}

export function stepOutputErrors(
  stepId: string,
  schema: StepOutputSchema,
  value: unknown,
): string[] {
  return schemaErrors(value, schema, `step "${stepId}" output`);
}

function validateStep(step: unknown, index: number): string[] {
  const label = `steps[${index}]`;
  if (!isPlainObject(step)) return [`${label} must be an object`];
  const errors: string[] = [];
  if (typeof step.id !== "string" || !step.id.trim()) {
    errors.push(`${label}.id must be a non-empty string`);
  }
  if (typeof step.run !== "function") {
    errors.push(`${label}.run must be a function`);
  }
  if (step.memoKey !== undefined && (typeof step.memoKey !== "string" || !step.memoKey.trim())) {
    errors.push(`${label}.memoKey must be a non-empty string when provided`);
  }
  if (step.input !== undefined && typeof step.input !== "function") {
    errors.push(`${label}.input must be a function when provided`);
  }
  errors.push(...validateSchemaShape(step.inputs, `${label}.inputs`).errors);
  errors.push(...validateSchemaShape(step.outputs, `${label}.outputs`).errors);

  if (step.dependsOn !== undefined) {
    if (!Array.isArray(step.dependsOn)) {
      errors.push(`${label}.dependsOn must be an array of step ids`);
    } else {
      const seen = new Set<string>();
      for (const dependency of step.dependsOn) {
        if (typeof dependency !== "string" || !dependency.trim()) {
          errors.push(`${label}.dependsOn entries must be non-empty strings`);
        } else if (seen.has(dependency)) {
          errors.push(`${label}.dependsOn contains duplicate "${dependency}"`);
        } else {
          seen.add(dependency);
        }
      }
    }
  }

  if (step.retry !== undefined) {
    if (!isPlainObject(step.retry)) {
      errors.push(`${label}.retry must be an object`);
    } else {
      if (
        typeof step.retry.maxAttempts !== "number" ||
        !Number.isInteger(step.retry.maxAttempts) ||
        step.retry.maxAttempts < 1
      ) {
        errors.push(`${label}.retry.maxAttempts must be an integer >= 1`);
      }
      if (
        step.retry.delayMs !== undefined &&
        (typeof step.retry.delayMs !== "number" ||
          !Number.isFinite(step.retry.delayMs) ||
          step.retry.delayMs < 0)
      ) {
        errors.push(`${label}.retry.delayMs must be a finite number >= 0`);
      }
    }
  }

  if (
    step.timeoutMs !== undefined &&
    (typeof step.timeoutMs !== "number" ||
      !Number.isFinite(step.timeoutMs) ||
      step.timeoutMs <= 0)
  ) {
    errors.push(`${label}.timeoutMs must be a finite number > 0`);
  }

  if (
    step.requiresApproval !== undefined &&
    typeof step.requiresApproval !== "boolean" &&
    (typeof step.requiresApproval !== "string" || !step.requiresApproval.trim())
  ) {
    errors.push(`${label}.requiresApproval must be a boolean or non-empty string`);
  }
  return errors;
}

/**
 * Validate the workflow shape and dependency graph. Returns the workflow
 * definition typed for callers; throws WorkflowValidationError on any issue.
 */
export function validateWorkflowDefinition(
  definition: unknown,
): asserts definition is WorkflowDefinition {
  if (!isPlainObject(definition)) {
    throw new WorkflowValidationError("workflow definition must be an object");
  }
  const errors: string[] = [];
  if (typeof definition.id !== "string" || !definition.id.trim()) {
    errors.push("workflow.id must be a non-empty string");
  }
  if (typeof definition.version !== "string" || !definition.version.trim()) {
    errors.push("workflow.version must be a non-empty string");
  }
  if (!Array.isArray(definition.steps) || definition.steps.length === 0) {
    errors.push("workflow.steps must be a non-empty array");
    throw new WorkflowValidationError(errors.join("; "));
  }
  const ids = new Set<string>();
  definition.steps.forEach((step, index) => {
    errors.push(...validateStep(step, index));
    if (isPlainObject(step) && typeof step.id === "string" && step.id.trim()) {
      if (ids.has(step.id)) errors.push(`duplicate step id "${step.id}"`);
      ids.add(step.id);
    }
  });
  if (errors.length > 0) {
    throw new WorkflowValidationError(errors.join("; "));
  }
  for (const step of definition.steps as StepDefinition[]) {
    for (const dependency of step.dependsOn ?? []) {
      if (dependency === step.id) {
        errors.push(`step "${step.id}" cannot depend on itself`);
      } else if (!ids.has(dependency)) {
        errors.push(`step "${step.id}" depends on unknown step "${dependency}"`);
      }
    }
  }
  if (errors.length > 0) {
    throw new WorkflowValidationError(errors.join("; "));
  }
  // Resolving the order also detects cycles.
  resolveExecutionOrder(definition as unknown as WorkflowDefinition);
}

/**
 * Deterministic topological order. Ready steps are always taken in their
 * declaration order, so equal workflows produce the same execution order.
 */
export function resolveExecutionOrder(definition: WorkflowDefinition): StepDefinition[] {
  const indexById = new Map<string, number>();
  definition.steps.forEach((step, index) => indexById.set(step.id, index));

  const remaining = new Map<string, number>();
  const dependents = new Map<string, string[]>();
  for (const step of definition.steps) {
    const dependencies = step.dependsOn ?? [];
    remaining.set(step.id, dependencies.length);
    for (const dependency of dependencies) {
      const list = dependents.get(dependency) ?? [];
      list.push(step.id);
      dependents.set(dependency, list);
    }
  }

  const ready: string[] = [];
  for (const step of definition.steps) {
    if ((remaining.get(step.id) ?? 0) === 0) ready.push(step.id);
  }
  ready.sort((a, b) => (indexById.get(a) ?? 0) - (indexById.get(b) ?? 0));

  const ordered: StepDefinition[] = [];
  const byId = new Map(definition.steps.map((step) => [step.id, step]));
  while (ready.length > 0) {
    const id = ready.shift() as string;
    ordered.push(byId.get(id) as StepDefinition);
    for (const dependent of dependents.get(id) ?? []) {
      const next = (remaining.get(dependent) ?? 0) - 1;
      remaining.set(dependent, next);
      if (next === 0) {
        ready.push(dependent);
        ready.sort((a, b) => (indexById.get(a) ?? 0) - (indexById.get(b) ?? 0));
      }
    }
  }
  if (ordered.length !== definition.steps.length) {
    const cycleIds = definition.steps
      .filter((step) => !ordered.some((orderedStep) => orderedStep.id === step.id))
      .map((step) => step.id)
      .sort();
    throw new WorkflowValidationError(
      `workflow dependency cycle detected among: ${cycleIds.join(", ")}`,
    );
  }
  return ordered;
}

/**
 * Deterministic memoization key for a step invocation. It binds the workflow
 * identity + version, step id, optional static memo-key component and the
 * canonical JSON of the resolved input. Changing any of those re-runs the
 * step; replaying the same contract hits the checkpoint.
 */
export function computeStepMemoKey(input: {
  workflowId: string;
  workflowVersion: string;
  stepId: string;
  stepMemoKey?: string;
  input: JsonObject;
}): string {
  const material = {
    workflowId: input.workflowId,
    workflowVersion: input.workflowVersion,
    stepId: input.stepId,
    memoKey: input.stepMemoKey ?? null,
    input: input.input,
  };
  let canonical: string;
  try {
    canonical = canonicalizeJcs(material);
  } catch (error) {
    throw new WorkflowValidationError(
      `cannot canonicalize memoization material: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  return `memo:sha256:${sha256Hex(canonical)}`;
}
