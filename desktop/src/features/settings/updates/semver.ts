/**
 * Semantic version comparison for the desktop update channel.
 *
 * Follows the SemVer 2.0.0 precedence rules, including prerelease ordering
 * (`1.0.0-alpha < 1.0.0-alpha.1 < 1.0.0-beta < 1.0.0-rc.1 < 1.0.0`), and
 * ignores build metadata. A leading `v` is tolerated because release tags
 * commonly carry one even though a manifest version should not.
 */

export interface Semver {
  major: number;
  minor: number;
  patch: number;
  prerelease: Array<string | number>;
}

// Core numbers have no leading zeros per the spec; a leading `v` is tolerated.
const SEMVER_PATTERN =
  /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;

export function parseSemver(input: string): Semver | null {
  const match = SEMVER_PATTERN.exec(input.trim());
  if (!match) return null;
  const prerelease: Array<string | number> = [];
  if (match[4]) {
    for (const part of match[4].split(".")) {
      if (part === "") return null;
      if (/^\d+$/.test(part)) {
        // Numeric prerelease identifiers have no leading zeros either.
        if (part.length > 1 && part.startsWith("0")) return null;
        prerelease.push(Number(part));
      } else {
        prerelease.push(part);
      }
    }
  }
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease,
  };
}

function compareIdentifier(left: string | number, right: string | number): number {
  const leftNumeric = typeof left === "number";
  const rightNumeric = typeof right === "number";
  // Numeric identifiers always have lower precedence than alphanumeric ones.
  if (leftNumeric && !rightNumeric) return -1;
  if (!leftNumeric && rightNumeric) return 1;
  if (leftNumeric && rightNumeric) return Math.sign((left as number) - (right as number));
  return (left as string) < (right as string)
    ? -1
    : (left as string) > (right as string)
      ? 1
      : 0;
}

/** -1, 0 or 1. Throws RangeError when either input is not a version. */
export function compareSemver(left: string, right: string): number {
  const a = parseSemver(left);
  const b = parseSemver(right);
  if (!a || !b) {
    throw new RangeError(`Invalid semantic version: ${!a ? left : right}`);
  }
  for (const key of ["major", "minor", "patch"] as const) {
    if (a[key] !== b[key]) return a[key] < b[key] ? -1 : 1;
  }
  // A release outranks any prerelease of the same core version.
  if (a.prerelease.length === 0 && b.prerelease.length === 0) return 0;
  if (a.prerelease.length === 0) return 1;
  if (b.prerelease.length === 0) return -1;
  const length = Math.max(a.prerelease.length, b.prerelease.length);
  for (let index = 0; index < length; index += 1) {
    const leftPart = a.prerelease[index];
    const rightPart = b.prerelease[index];
    // A shorter prerelease list has lower precedence when it is a prefix.
    if (leftPart === undefined) return -1;
    if (rightPart === undefined) return 1;
    const order = compareIdentifier(leftPart, rightPart);
    if (order !== 0) return order;
  }
  return 0;
}

export function isNewerVersion(candidate: string, current: string): boolean {
  return compareSemver(candidate, current) > 0;
}
