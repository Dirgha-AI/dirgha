/**
 * Dependency-free request identity helpers.
 *
 * `requestFingerprint` canonicalizes the request (sorted object keys, JSON
 * semantics) and hashes it with FNV-1a 64-bit. This is a de-duplication hash,
 * not a security primitive: it only needs to be stable across reloads and
 * platforms, which FNV-1a over UTF-16 code units is.
 */

/** JSON-compatible normalization: sorted keys, JSON semantics for holes. */
function normalize(value: unknown, seen: Set<object>): unknown {
  if (value === null) return null;
  switch (typeof value) {
    case "string":
    case "boolean":
      return value;
    case "number":
      return Number.isFinite(value) ? value : null;
    case "bigint":
      return value.toString();
    case "undefined":
    case "function":
    case "symbol":
      return undefined;
    case "object":
      break;
    default:
      return undefined;
  }
  const object = value as object;
  if (seen.has(object)) throw new TypeError("Cannot canonicalize a circular structure");
  seen.add(object);
  let normalized: unknown;
  try {
    const toJson = (object as { toJSON?: () => unknown }).toJSON;
    if (typeof toJson === "function") {
      normalized = normalize(toJson.call(object), seen);
    } else if (Array.isArray(object)) {
      normalized = object.map((entry) => {
        const item = normalize(entry, seen);
        return item === undefined ? null : item;
      });
    } else {
      const record = object as Record<string, unknown>;
      const out: Record<string, unknown> = {};
      for (const key of Object.keys(record).sort()) {
        const item = normalize(record[key], seen);
        if (item !== undefined) out[key] = item;
      }
      normalized = out;
    }
  } finally {
    seen.delete(object);
  }
  return normalized;
}

/** Deterministic JSON string: object keys sorted, JSON semantics. */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(normalize(value, new Set())) ?? "null";
}

const FNV_OFFSET_BASIS = 0xcbf29ce484222325n;
const FNV_PRIME = 0x100000001b3n;
const UINT64_MASK = 0xffffffffffffffffn;

/** FNV-1a 64-bit as 16 lowercase hex characters. */
export function fnv1a64(input: string): string {
  let hash = FNV_OFFSET_BASIS;
  for (let index = 0; index < input.length; index += 1) {
    hash ^= BigInt(input.charCodeAt(index));
    hash = (hash * FNV_PRIME) & UINT64_MASK;
  }
  return hash.toString(16).padStart(16, "0");
}

export interface FingerprintInput {
  method: string;
  url: string;
  body?: unknown;
  baseVersion?: string | number;
}

/** Stable hash of the semantic content of a request. */
export function requestFingerprint(input: FingerprintInput): string {
  return fnv1a64(
    canonicalJson({
      method: input.method.toUpperCase(),
      url: input.url,
      body: input.body ?? null,
      baseVersion: input.baseVersion ?? null,
    }),
  );
}

let fallbackCounter = 0;

/**
 * UUID when the platform provides one, otherwise a time+counter+random key.
 * The fallback is unique per process and monotonic within it.
 */
export function createIdempotencyKey(): string {
  const cryptoObject = globalThis.crypto as Crypto | undefined;
  if (cryptoObject && typeof cryptoObject.randomUUID === "function") {
    return cryptoObject.randomUUID();
  }
  fallbackCounter += 1;
  const random = Math.random().toString(36).slice(2, 10);
  return `idem-${Date.now().toString(36)}-${fallbackCounter.toString(36)}-${random}`;
}
