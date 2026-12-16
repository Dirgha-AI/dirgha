/**
 * Shared deterministic primitives for assay evaluation.
 *
 * These helpers perform no I/O and depend only on their arguments, so every
 * assay family that uses them inherits the same reproducibility guarantees.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { createHash } from "node:crypto";

export interface AssayControlInput {
  readonly control_id: string;
  readonly expected: string;
  readonly observed: string;
  readonly passed: boolean;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

export function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

export function isSha256(value: unknown): value is string {
  return typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
}

export function sha256(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

/** Locale-independent string ordering used for every deterministic sort. */
export function compareStrings(left: string, right: string): number {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

/** Collapse negative zero so canonical JSON and hashes are stable. */
export function normalizeZero(value: number): number {
  return Object.is(value, -0) ? 0 : value;
}

/** Order-independent mean that resists overflow for extreme finite values. */
export function mean(values: readonly number[]): number {
  if (values.length === 0) return 0;
  const scale = values.reduce((maximum, value) => Math.max(maximum, Math.abs(value)), 0);
  if (scale === 0) return 0;
  const normalizedSum = values.reduce((sum, value) => sum + value / scale, 0);
  return (normalizedSum / values.length) * scale;
}

/**
 * Population coefficient of variation. A zero-mean all-zero set has CV 0; a
 * zero-mean set containing a non-zero value has infinite CV.
 */
export function coefficientOfVariation(values: readonly number[]): number {
  if (values.length === 0) return Number.POSITIVE_INFINITY;
  const average = mean(values);
  if (average === 0) return values.every((value) => value === 0) ? 0 : Number.POSITIVE_INFINITY;
  const variance = values.reduce((sum, value) => sum + (value - average) ** 2, 0) / values.length;
  const cv = Math.sqrt(variance) / Math.abs(average);
  return Number.isFinite(cv) ? cv : Number.POSITIVE_INFINITY;
}
