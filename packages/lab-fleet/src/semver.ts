/**
 * Strict Semantic Versioning 2.0.0 parsing and precedence.
 *
 * Build metadata is accepted but ignored for precedence. Prerelease
 * identifiers are compared with the semver rules: numeric identifiers
 * compare numerically, numeric identifiers rank below alphanumeric ones,
 * and a release without a prerelease ranks above any prerelease.
 */

import { FleetError } from "./errors.js";

const SEMVER_PATTERN =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*))?(?:\+([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/;

export interface Semver {
  readonly major: number;
  readonly minor: number;
  readonly patch: number;
  readonly prerelease: readonly (string | number)[];
}

/** True only for a syntactically valid semver string. */
export function isSemver(value: unknown): value is string {
  return typeof value === "string" && SEMVER_PATTERN.test(value);
}

/** Parse a strict semver string, or throw `FleetError` with code INVALID_SEMVER. */
export function parseSemver(value: unknown): Semver {
  if (typeof value !== "string" || !isSemver(value)) {
    throw new FleetError("INVALID_SEMVER", `Invalid semver: ${String(value)}`, { version: value });
  }
  const match = SEMVER_PATTERN.exec(value)!;
  const prerelease = match[4] === undefined
    ? []
    : match[4].split(".").map((identifier) => /^\d+$/.test(identifier) ? Number(identifier) : identifier);
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease,
  };
}

function comparePrerelease(left: readonly (string | number)[], right: readonly (string | number)[]): -1 | 0 | 1 {
  if (left.length === 0 && right.length === 0) return 0;
  // A normal release has higher precedence than any prerelease.
  if (left.length === 0) return 1;
  if (right.length === 0) return -1;

  const shared = Math.min(left.length, right.length);
  for (let index = 0; index < shared; index += 1) {
    const a = left[index]!;
    const b = right[index]!;
    if (a === b) continue;
    if (typeof a === "number" && typeof b === "number") return a < b ? -1 : 1;
    if (typeof a === "number") return -1;
    if (typeof b === "number") return 1;
    return a < b ? -1 : 1;
  }
  if (left.length === right.length) return 0;
  return left.length < right.length ? -1 : 1;
}

/** Compare two strict semver strings by precedence. */
export function compareSemver(left: string, right: string): -1 | 0 | 1 {
  const a = parseSemver(left);
  const b = parseSemver(right);
  for (const field of ["major", "minor", "patch"] as const) {
    if (a[field] !== b[field]) return a[field] < b[field] ? -1 : 1;
  }
  return comparePrerelease(a.prerelease, b.prerelease);
}
