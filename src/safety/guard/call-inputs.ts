/**
 * Canonical masked call material for synthetic Guard decisions.
 *
 * Bridges that turn a non-Guard verdict (the WASM gate, the synchronous
 * runtime permission engines) into a `GuardDecision` must feed the explain
 * trace the same masked input record the rule engine would. One helper keeps
 * that shape identical across bridges: `tool`, `action`, `target`, optional
 * `actor`, `input` and `metadata` (with `s2_critical` folded in when known).
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { maskGuardRecord, type GuardMaskOptions } from "./masking.js";
import type {
  GuardCall,
  GuardMaskingSummary,
} from "./types.js";

export interface MaskedCallInputs {
  inputs: Record<string, unknown>;
  masking: GuardMaskingSummary;
}

/** Mask the canonical call material and summarize the redactions. */
export function buildMaskedCallInputs(
  call: GuardCall,
  maskOptions: GuardMaskOptions,
  isS2Critical?: boolean,
): MaskedCallInputs {
  const raw: Record<string, unknown> = {};
  if (call && typeof call === "object") {
    raw.tool = typeof call.tool === "string" ? call.tool : String(call.tool ?? "");
    raw.action =
      typeof call.action === "string" ? call.action : String(call.action ?? "");
    raw.target =
      typeof call.target === "string" ? call.target : String(call.target ?? "");
    if (call.actor !== undefined) raw.actor = call.actor;
    if (call.inputs !== undefined) raw.input = call.inputs;
    if (call.metadata !== undefined) raw.metadata = call.metadata;
  }
  if (isS2Critical !== undefined) {
    raw.metadata = {
      ...(raw.metadata as Record<string, unknown> | undefined),
      s2_critical: isS2Critical,
    };
  }
  const masked = maskGuardRecord(raw, maskOptions);
  return {
    inputs: masked.value,
    masking: { applied: masked.applied, redactions: masked.redactions },
  };
}
