/**
 * Minimal semantic-version ranges for stack module constraints.
 *
 * Supported: exact versions (`1.4.0`, `v1.4.0`, `=1.4.0`), caret (`^1.4.0`,
 * `^0.3.0`, `^0.0.3`), tilde (`~1.4.0`, `~1.4`, `~1`), comparators (`>1.0.0`,
 * `>=1.0.0`, `<2.0.0`, `<=2.0.0`), space-separated AND sets, `||` OR sets,
 * hyphen ranges (`1.2.3 - 2.3.4`) and wildcards (`1.x`, `1.2.*`, `*`).
 *
 * Prerelease candidates follow the usual rule: a version with a prerelease
 * only satisfies a comparator set that itself mentions a prerelease (an exact
 * prerelease pin therefore works). Build metadata (`+...`) is ignored.
 *
 * Licensed under the Apache License, Version 2.0.
 */

export interface ParsedVersion {
  readonly major: number;
  readonly minor: number;
  readonly patch: number;
  readonly prerelease: readonly string[];
  /** How many numeric components were written (1, 2 or 3). */
  readonly specified: number;
  readonly raw: string;
}

type ComparatorOp = "=" | ">" | ">=" | "<" | "<=";

interface Comparator {
  readonly op: ComparatorOp;
  readonly version: ParsedVersion;
}

const VERSION_RE =
  /^v?(\d+)(?:\.(\d+))?(?:\.(\d+))?(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

export function parseVersion(input: unknown): ParsedVersion | null {
  if (typeof input !== "string") return null;
  const match = VERSION_RE.exec(input.trim());
  if (!match) return null;
  return {
    major: Number(match[1]),
    minor: match[2] === undefined ? 0 : Number(match[2]),
    patch: match[3] === undefined ? 0 : Number(match[3]),
    prerelease: match[4] ? match[4].split(".") : [],
    specified: match[3] !== undefined ? 3 : match[2] !== undefined ? 2 : 1,
    raw: input.trim(),
  };
}

function comparePrerelease(a: readonly string[], b: readonly string[]): number {
  if (a.length === 0 && b.length === 0) return 0;
  if (a.length === 0) return 1;
  if (b.length === 0) return -1;
  const length = Math.max(a.length, b.length);
  for (let index = 0; index < length; index += 1) {
    const left = a[index];
    const right = b[index];
    if (left === undefined) return -1;
    if (right === undefined) return 1;
    if (left === right) continue;
    const leftNum = /^\d+$/.test(left) ? Number(left) : null;
    const rightNum = /^\d+$/.test(right) ? Number(right) : null;
    if (leftNum !== null && rightNum !== null) return leftNum < rightNum ? -1 : 1;
    if (leftNum !== null) return -1;
    if (rightNum !== null) return 1;
    return left < right ? -1 : 1;
  }
  return 0;
}

export function compareVersions(a: ParsedVersion, b: ParsedVersion): number {
  if (a.major !== b.major) return a.major < b.major ? -1 : 1;
  if (a.minor !== b.minor) return a.minor < b.minor ? -1 : 1;
  if (a.patch !== b.patch) return a.patch < b.patch ? -1 : 1;
  return comparePrerelease(a.prerelease, b.prerelease);
}

function plain(major: number, minor: number, patch: number): ParsedVersion {
  return { major, minor, patch, prerelease: [], specified: 3, raw: `${major}.${minor}.${patch}` };
}

function caretUpper(base: ParsedVersion): ParsedVersion {
  if (base.specified === 1) return plain(base.major + 1, 0, 0);
  if (base.major > 0) return plain(base.major + 1, 0, 0);
  if (base.specified === 2) return plain(0, base.minor + 1, 0);
  if (base.minor > 0) return plain(0, base.minor + 1, 0);
  return plain(0, 0, base.patch + 1);
}

function tildeUpper(base: ParsedVersion): ParsedVersion {
  if (base.specified === 1) return plain(base.major + 1, 0, 0);
  return plain(base.major, base.minor + 1, 0);
}

const WILDCARD_RE = /^v?(\d+|x|X|\*)(?:\.(\d+|x|X|\*))?(?:\.(\d+|x|X|\*))?$/;

function wildcardComparators(token: string): Comparator[] | null {
  const match = WILDCARD_RE.exec(token);
  if (!match) return null;
  const parts = [match[1], match[2], match[3]];
  if (!parts.some((part) => part === "x" || part === "X" || part === "*")) return null;
  const numeric = (part: string | undefined): number | null => {
    if (part === undefined || part === "x" || part === "X" || part === "*") return null;
    return Number(part);
  };
  const major = numeric(parts[0]);
  const minor = numeric(parts[1]);
  const patch = numeric(parts[2]);
  if (major === null) return [];
  const lower = plain(major, minor ?? 0, patch ?? 0);
  const upper =
    minor === null ? plain(major + 1, 0, 0) : patch === null ? plain(major, minor + 1, 0) : null;
  if (upper === null) return [{ op: "=", version: lower }];
  return [
    { op: ">=", version: lower },
    { op: "<", version: upper },
  ];
}

function parseComparatorToken(token: string): Comparator[] | null {
  if (token === "*" || token === "x" || token === "X") return [];
  const wildcard = wildcardComparators(token);
  if (wildcard !== null) return wildcard;

  const prefixed = /^(\^|~|>=|<=|>|<|=)?\s*(.+)$/.exec(token);
  if (!prefixed) return null;
  const operator = prefixed[1] ?? "=";
  const base = parseVersion(prefixed[2]!);
  if (!base) return null;
  // `=1.2` means >=1.2.0 <1.3.0 in npm semantics; a full `=1.2.3` is exact.
  if (operator === "=" && base.specified < 3 && base.prerelease.length === 0) {
    return [
      { op: ">=", version: plain(base.major, base.minor, base.patch) },
      { op: "<", version: tildeUpper({ ...base, specified: 2 }) },
    ];
  }
  if (operator === "^") {
    return [
      { op: ">=", version: base },
      { op: "<", version: caretUpper(base) },
    ];
  }
  if (operator === "~") {
    return [
      { op: ">=", version: base },
      { op: "<", version: tildeUpper(base) },
    ];
  }
  return [{ op: operator as ComparatorOp, version: base }];
}

function parseComparatorSet(text: string): Comparator[] | null {
  const trimmed = text.trim();
  if (trimmed === "") return null;
  // Hyphen range: `1.2.3 - 2.3.4` (spaces around the dash are required).
  const hyphen = /^(\S+)\s+-\s+(\S+)$/.exec(trimmed);
  if (hyphen) {
    const lower = parseVersion(hyphen[1]!);
    const upper = parseVersion(hyphen[2]!);
    if (!lower || !upper) return null;
    return [
      { op: ">=", version: lower },
      { op: "<=", version: upper },
    ];
  }
  const rawTokens = trimmed.split(/\s+/).filter((token) => token.length > 0);
  const tokens: string[] = [];
  for (let index = 0; index < rawTokens.length; index += 1) {
    const token = rawTokens[index]!;
    if (/^(>=|<=|>|<|=|\^|~)$/.test(token) && index + 1 < rawTokens.length) {
      tokens.push(`${token}${rawTokens[index + 1]!}`);
      index += 1;
    } else {
      tokens.push(token);
    }
  }
  const comparators: Comparator[] = [];
  for (const token of tokens) {
    const parsed = parseComparatorToken(token);
    if (parsed === null) return null;
    comparators.push(...parsed);
  }
  return comparators;
}

/** Parse a range into OR-of-AND comparator sets, or null when invalid. */
export function parseVersionRange(range: unknown): readonly (readonly Comparator[])[] | null {
  if (typeof range !== "string" || range.trim().length === 0) return null;
  const sets: Comparator[][] = [];
  for (const part of range.split("||")) {
    const set = parseComparatorSet(part);
    if (set === null) return null;
    sets.push(set);
  }
  return sets;
}

export function isValidVersionRange(range: unknown): boolean {
  return parseVersionRange(range) !== null;
}

/** True when the constraint is a plain exact version (no operators/wildcards). */
export function isExactVersionRange(range: unknown): boolean {
  if (typeof range !== "string") return false;
  const trimmed = range.trim();
  if (/[\s|<>~^*]/.test(trimmed)) return false;
  if (trimmed.startsWith("=")) return false;
  const wildcard = wildcardComparators(trimmed);
  if (wildcard !== null) return false;
  return parseVersion(trimmed) !== null;
}

function testComparator(candidate: ParsedVersion, comparator: Comparator): boolean {
  const order = compareVersions(candidate, comparator.version);
  switch (comparator.op) {
    case "=":
      return order === 0;
    case ">":
      return order > 0;
    case ">=":
      return order >= 0;
    case "<":
      return order < 0;
    case "<=":
      return order <= 0;
  }
}

/** Whether `version` satisfies the semver `range` (see module header). */
export function satisfiesRange(version: unknown, range: unknown): boolean {
  const candidate = parseVersion(version);
  if (!candidate) return false;
  const sets = parseVersionRange(range);
  if (!sets) return false;
  return sets.some((set) => {
    if (candidate.prerelease.length > 0) {
      const setMentionsPrerelease = set.some((c) => c.version.prerelease.length > 0);
      if (!setMentionsPrerelease) return false;
    }
    return set.every((comparator) => testComparator(candidate, comparator));
  });
}

/** Highest version string satisfying `range`, or null. Ties keep the first. */
export function maxSatisfying(versions: readonly string[], range: unknown): string | null {
  let best: string | null = null;
  let bestParsed: ParsedVersion | null = null;
  for (const version of versions) {
    if (!satisfiesRange(version, range)) continue;
    const parsed = parseVersion(version);
    if (!parsed || (bestParsed && compareVersions(parsed, bestParsed) <= 0)) continue;
    best = version;
    bestParsed = parsed;
  }
  return best;
}
