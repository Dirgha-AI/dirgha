/**
 * Formal verifier module barrel (AV11).
 *
 * Licensed under the Apache License, Version 2.0.
 */

export * from "./types.js";
export { detectLeanToolchain, MISSING_LEAN_REASON, type DetectLeanOptions } from "./toolchain.js";
export {
  FormalSpecError,
  defaultProposition,
  leanIdentifier,
  parseFormalTaskSpec,
  renderLeanTask,
  safeFileStem,
  type RenderedLeanTask,
} from "./task.js";
export {
  DEFAULT_LEAN_TIMEOUT_MS,
  defaultLeanRunner,
  hasPlaceholderProof,
  runFormalCheck,
  type RunFormalCheckOptions,
} from "./runner.js";
export {
  applyFormalFix,
  evaluateFormalSpec,
  runFormalCounterexample,
  type ApplyFormalFixOptions,
  type DraftFixOptions,
  type EvaluatePropertyResult,
  type RunCounterexampleOptions,
} from "./counterexample.js";
