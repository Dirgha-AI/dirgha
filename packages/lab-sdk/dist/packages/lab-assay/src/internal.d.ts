/**
 * Shared deterministic primitives for assay evaluation.
 *
 * These helpers perform no I/O and depend only on their arguments, so every
 * assay family that uses them inherits the same reproducibility guarantees.
 *
 * Licensed under the Apache License, Version 2.0.
 */
export interface AssayControlInput {
    readonly control_id: string;
    readonly expected: string;
    readonly observed: string;
    readonly passed: boolean;
}
export declare function isRecord(value: unknown): value is Record<string, unknown>;
export declare function isNonEmptyString(value: unknown): value is string;
export declare function isFiniteNumber(value: unknown): value is number;
export declare function isSha256(value: unknown): value is string;
export declare function sha256(value: string): string;
/** Locale-independent string ordering used for every deterministic sort. */
export declare function compareStrings(left: string, right: string): number;
/** Collapse negative zero so canonical JSON and hashes are stable. */
export declare function normalizeZero(value: number): number;
/** Order-independent mean that resists overflow for extreme finite values. */
export declare function mean(values: readonly number[]): number;
/**
 * Population coefficient of variation. A zero-mean all-zero set has CV 0; a
 * zero-mean set containing a non-zero value has infinite CV.
 */
export declare function coefficientOfVariation(values: readonly number[]): number;
