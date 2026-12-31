/**
 * JSON Schema check for `dirgha run --json-schema <schema-or-file>`.
 *
 * Supports the validation keywords a structured-output schema needs: type,
 * enum, const, anyOf/oneOf/allOf, properties/required/additionalProperties,
 * items/minItems/maxItems, minimum/maximum, minLength/maxLength and pattern.
 */

import { readFileSync } from "node:fs";
import { resolve } from "node:path";

export interface JsonSchemaViolation {
  path: string;
  message: string;
}

/** Resolve `--json-schema` (inline JSON or a path to a schema file). */
export function loadJsonSchemaArgument(
  raw: string,
  cwd: string,
): { schema?: Record<string, unknown>; error?: string } {
  let text = raw;
  if (!raw.trimStart().startsWith("{")) {
    const file = resolve(cwd, raw);
    try {
      text = readFileSync(file, "utf8");
    } catch {
      return { error: `cannot read schema file ${file}` };
    }
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { error: "schema is not valid JSON" };
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return { error: "schema must be a JSON object" };
  }
  return { schema: parsed as Record<string, unknown> };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function typeMatches(expected: unknown, value: unknown): boolean {
  if (typeof expected !== "string") return false;
  if (expected === "integer") return typeof value === "number" && Number.isInteger(value);
  if (expected === "number") return typeof value === "number" && Number.isFinite(value);
  if (expected === "array") return Array.isArray(value);
  if (expected === "object") return isRecord(value);
  if (expected === "null") return value === null;
  return typeof value === expected;
}

function sameJson(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

export function validateJsonSchema(
  schema: unknown,
  value: unknown,
  path = "$",
): JsonSchemaViolation[] {
  const out: JsonSchemaViolation[] = [];
  if (schema === true) return out;
  if (schema === false) {
    out.push({ path, message: "no value is allowed" });
    return out;
  }
  if (!isRecord(schema)) {
    out.push({ path, message: "schema must be an object" });
    return out;
  }
  if (schema.type !== undefined) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    if (!types.some((t) => typeMatches(t, value))) {
      out.push({ path, message: `expected type ${types.join("|")}` });
      return out;
    }
  }
  if (Array.isArray(schema.enum) && !schema.enum.some((v) => sameJson(v, value))) {
    out.push({ path, message: "value is not one of the allowed enum values" });
  }
  if (schema.const !== undefined && !sameJson(schema.const, value)) {
    out.push({ path, message: "value does not equal the const value" });
  }
  if (Array.isArray(schema.allOf)) {
    for (const branch of schema.allOf) out.push(...validateJsonSchema(branch, value, path));
  }
  if (Array.isArray(schema.anyOf)) {
    if (!schema.anyOf.some((branch) => validateJsonSchema(branch, value, path).length === 0)) {
      out.push({ path, message: "value does not match any of the anyOf schemas" });
    }
  }
  if (Array.isArray(schema.oneOf)) {
    const matches = schema.oneOf.filter(
      (branch) => validateJsonSchema(branch, value, path).length === 0,
    ).length;
    if (matches !== 1) {
      out.push({ path, message: `value must match exactly one oneOf schema (matched ${matches})` });
    }
  }
  if (typeof value === "string") {
    if (typeof schema.minLength === "number" && value.length < schema.minLength) {
      out.push({ path, message: `string must be at least ${schema.minLength} characters` });
    }
    if (typeof schema.maxLength === "number" && value.length > schema.maxLength) {
      out.push({ path, message: `string must be at most ${schema.maxLength} characters` });
    }
    if (typeof schema.pattern === "string") {
      try {
        if (!new RegExp(schema.pattern).test(value)) {
          out.push({ path, message: `string must match pattern ${schema.pattern}` });
        }
      } catch {
        out.push({ path, message: `invalid schema pattern ${JSON.stringify(schema.pattern)}` });
      }
    }
  }
  if (typeof value === "number") {
    if (typeof schema.minimum === "number" && value < schema.minimum) {
      out.push({ path, message: `number must be >= ${schema.minimum}` });
    }
    if (typeof schema.maximum === "number" && value > schema.maximum) {
      out.push({ path, message: `number must be <= ${schema.maximum}` });
    }
  }
  if (Array.isArray(value)) {
    if (typeof schema.minItems === "number" && value.length < schema.minItems) {
      out.push({ path, message: `array must have at least ${schema.minItems} items` });
    }
    if (typeof schema.maxItems === "number" && value.length > schema.maxItems) {
      out.push({ path, message: `array must have at most ${schema.maxItems} items` });
    }
    if (schema.items !== undefined) {
      value.forEach((item, index) => {
        out.push(...validateJsonSchema(schema.items, item, `${path}[${index}]`));
      });
    }
  }
  if (isRecord(value)) {
    if (Array.isArray(schema.required)) {
      for (const key of schema.required) {
        if (typeof key === "string" && !(key in value)) {
          out.push({ path, message: `missing required property ${key}` });
        }
      }
    }
    const properties = isRecord(schema.properties) ? schema.properties : {};
    for (const [key, propertySchema] of Object.entries(properties)) {
      if (key in value) {
        out.push(...validateJsonSchema(propertySchema, value[key], `${path}.${key}`));
      }
    }
    if (schema.additionalProperties === false) {
      for (const key of Object.keys(value)) {
        if (!(key in properties)) {
          out.push({ path, message: `unexpected property ${key}` });
        }
      }
    }
  }
  return out;
}

/** Check that the assistant's final text is JSON matching the schema. */
export function checkStructuredOutput(
  schema: unknown,
  text: string,
): { ok: true; value: unknown } | { ok: false; message: string } {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return { ok: false, message: "structured output is not valid JSON" };
  }
  const violations = validateJsonSchema(schema, value);
  if (violations.length === 0) return { ok: true, value };
  const detail = violations
    .slice(0, 3)
    .map((v) => `${v.path}: ${v.message}`)
    .join("; ");
  return { ok: false, message: `structured output does not match --json-schema (${detail})` };
}
