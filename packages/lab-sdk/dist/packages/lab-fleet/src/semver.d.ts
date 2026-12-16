/**
 * Strict Semantic Versioning 2.0.0 parsing and precedence.
 *
 * Build metadata is accepted but ignored for precedence. Prerelease
 * identifiers are compared with the semver rules: numeric identifiers
 * compare numerically, numeric identifiers rank below alphanumeric ones,
 * and a release without a prerelease ranks above any prerelease.
 */
export interface Semver {
    readonly major: number;
    readonly minor: number;
    readonly patch: number;
    readonly prerelease: readonly (string | number)[];
}
/** True only for a syntactically valid semver string. */
export declare function isSemver(value: unknown): value is string;
/** Parse a strict semver string, or throw `FleetError` with code INVALID_SEMVER. */
export declare function parseSemver(value: unknown): Semver;
/** Compare two strict semver strings by precedence. */
export declare function compareSemver(left: string, right: string): -1 | 0 | 1;
