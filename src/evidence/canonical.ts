/**
 * Dependency-free RFC 8785 canonical JSON and SHA-256 helpers for evidence.
 *
 * Kept separate from the policy/runtime crypto module so the Control Plane can
 * verify canonical receipts without importing the agent policy engine.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { createHash } from "node:crypto";

export function canonicalizeJcs(value: unknown): string {
  if (value === null) return "null";
  const type = typeof value;
  if (type === "boolean") return value ? "true" : "false";
  if (type === "number") {
    if (!Number.isFinite(value as number)) {
      throw new Error("RFC-8785 JCS cannot serialize non-finite numbers");
    }
    return Object.is(value, -0) ? "0" : JSON.stringify(value);
  }
  if (type === "string") return JSON.stringify(value);
  if (Array.isArray(value)) {
    return `[${value.map((item) => (item === undefined ? "null" : canonicalizeJcs(item))).join(",")}]`;
  }
  if (type === "object") {
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record)
      .filter((key) => record[key] !== undefined)
      .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalizeJcs(record[key])}`).join(",")}}`;
  }
  throw new Error(`RFC-8785 JCS cannot serialize a value of type "${type}"`);
}

export function sha256Hex(input: string | Buffer | Uint8Array): string {
  return createHash("sha256").update(input).digest("hex");
}
