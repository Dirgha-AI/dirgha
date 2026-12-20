// Licensed under the Apache License, Version 2.0.

/**
 * Injectable clock and RNG for the agent loop.
 *
 * Production paths use {@link createSystemRuntime}, which reads the wall
 * clock and a cryptographic id source. Deterministic replay and eval fixtures
 * use {@link createDeterministicRuntime}: time advances by a fixed step on
 * every read and ids/random draws come from a seeded PRNG, so two runs with
 * the same seed and step produce byte-identical events, timestamps and
 * durations.
 */

import { randomUUID } from 'node:crypto';

export interface RunRuntime {
  /** Milliseconds since the Unix epoch. */
  now(): number;
  /** ISO-8601 timestamp derived from the clock. */
  iso(): string;
  /** Uniform draw in [0, 1) from the runtime's RNG. */
  random(): number;
  /** Stable id for sessions, runs or traces. */
  id(prefix?: string): string;
}

export interface DeterministicRuntimeOptions {
  /** First clock value in milliseconds. Defaults to 2026-01-01T00:00:00.000Z. */
  startMs?: number;
  /** Milliseconds added on every clock read. Defaults to 1. */
  stepMs?: number;
  /** Seed for the PRNG. Defaults to 1. */
  seed?: number;
}

const DEFAULT_START_MS = Date.UTC(2026, 0, 1, 0, 0, 0, 0);

/** Small deterministic PRNG (mulberry32); returns a uniform draw in [0, 1). */
function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Deterministic runtime: each `now()`/`iso()` read advances the clock by
 * `stepMs`; `random()` and `id()` draw from the seeded PRNG. Two runtimes
 * created with the same options consume the same sequence.
 */
export function createDeterministicRuntime(
  opts: DeterministicRuntimeOptions = {},
): RunRuntime {
  const startMs = opts.startMs ?? DEFAULT_START_MS;
  const stepMs = opts.stepMs ?? 1;
  const rng = mulberry32(opts.seed ?? 1);
  let current = startMs;
  let idCounter = 0;

  const nextClock = (): number => {
    const value = current;
    current += stepMs;
    return value;
  };

  return {
    now: nextClock,
    iso: () => new Date(nextClock()).toISOString(),
    random: () => rng(),
    id: (prefix = 'id') => {
      idCounter += 1;
      const entropy = Math.floor(rng() * 0xffffffff)
        .toString(36)
        .padStart(6, '0');
      return `${prefix}-${idCounter.toString(36)}-${entropy}`;
    },
  };
}

/** Wall-clock runtime used by interactive and daemon runs. */
export function createSystemRuntime(): RunRuntime {
  return {
    now: () => Date.now(),
    iso: () => new Date().toISOString(),
    random: () => Math.random(),
    id: (prefix = 'id') => (prefix === 'id' ? randomUUID() : `${prefix}-${randomUUID()}`),
  };
}
