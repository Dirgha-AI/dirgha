/**
 * Dependency-free RFC 8785 canonical JSON and SHA-256 helpers for evidence.
 *
 * Kept separate from the policy/runtime crypto module so the Control Plane can
 * verify canonical receipts without importing the agent policy engine.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { createHash, createPublicKey, type KeyObject } from "node:crypto";

/**
 * Serialize a string per RFC 8785 §3.2.2.2.
 *
 * - `"` and `\` are escaped as `\"` and `\\`.
 * - U+0008, U+0009, U+000A, U+000C and U+000D use the mandatory JSON short
 *   forms `\b`, `\t`, `\n`, `\f`, `\r`.
 * - Every other C0 control (U+0000..U+001F) is escaped as lowercase `\u00xx`.
 * - Every other code point is emitted as-is (no Unicode normalization).
 *
 * Lone UTF-16 surrogates are not Unicode scalar values; the RFC requires a
 * compliant implementation to terminate with an error rather than emit them.
 */
function serializeJcsString(value: string): string {
  let out = '"';
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    switch (code) {
      case 0x22:
        out += '\\"';
        break;
      case 0x5c:
        out += "\\\\";
        break;
      case 0x08:
        out += "\\b";
        break;
      case 0x09:
        out += "\\t";
        break;
      case 0x0a:
        out += "\\n";
        break;
      case 0x0c:
        out += "\\f";
        break;
      case 0x0d:
        out += "\\r";
        break;
      default:
        if (code < 0x20) {
          out += `\\u${code.toString(16).padStart(4, "0")}`;
        } else if (code >= 0xd800 && code <= 0xdbff) {
          const next = value.charCodeAt(index + 1);
          if (!(next >= 0xdc00 && next <= 0xdfff)) {
            throw new Error("RFC-8785 JCS cannot serialize a lone UTF-16 surrogate");
          }
          out += value[index] + value[index + 1];
          index += 1;
        } else if (code >= 0xdc00 && code <= 0xdfff) {
          throw new Error("RFC-8785 JCS cannot serialize a lone UTF-16 surrogate");
        } else {
          out += value[index];
        }
    }
  }
  return `${out}"`;
}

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
  if (typeof value === "string") return serializeJcsString(value);
  if (Array.isArray(value)) {
    return `[${value.map((item) => (item === undefined ? "null" : canonicalizeJcs(item))).join(",")}]`;
  }
  if (type === "object") {
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record)
      .filter((key) => record[key] !== undefined)
      .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${keys.map((key) => `${serializeJcsString(key)}:${canonicalizeJcs(record[key])}`).join(",")}}`;
  }
  throw new Error(`RFC-8785 JCS cannot serialize a value of type "${type}"`);
}

export function sha256Hex(input: string | Buffer | Uint8Array): string {
  return createHash("sha256").update(input).digest("hex");
}

/**
 * Stable `key:sha256:<hex>` fingerprint of an Ed25519 public key (SPKI DER).
 * Receipts, checkpoints, and DSSE envelopes bind their `issuer` to this
 * fingerprint so verification can reject a payload signed under a different
 * identity than the trusted key.
 */
export function publicKeyFingerprint(publicKey: string | KeyObject): string {
  const keyObject =
    typeof publicKey === "string" || publicKey.type !== "public"
      ? createPublicKey(publicKey)
      : publicKey;
  const der = keyObject.export({ type: "spki", format: "der" });
  return `key:sha256:${sha256Hex(der)}`;
}
