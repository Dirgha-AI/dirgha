/**
 * Shared option parsing for the headless entry points (`ask`, `run`, and the
 * interactive one-shot path): loop-guard thresholds and the provider request
 * timeout. Values come from CLI flags, environment variables, and config —
 * flags win over env, env wins over config, config wins over the built-in
 * defaults.
 */

import type { LoopGuardConfig } from "../subagents/loop-guard.js";

export const LOOP_GUARD_FLAGS: ReadonlyArray<
  readonly [keyof LoopGuardConfig, string]
> = [
  ["maxRepeatedToolCalls", "max-repeated-tool-calls"],
  ["maxTurnsWithoutProgress", "max-turns-without-progress"],
  ["maxIdenticalRefusals", "max-identical-refusals"],
  ["maxIdenticalContentRepeats", "max-identical-content-repeats"],
  ["maxIdenticalErrors", "max-identical-errors"],
  ["maxNoProgressTurns", "max-no-progress-turns"],
];

function parsePositiveInt(raw: string | boolean): number | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return undefined;
  const value = Number.parseInt(trimmed, 10);
  return Number.isFinite(value) && value > 0 ? value : undefined;
}

export function parseLoopGuardFlags(
  flags: Record<string, string | boolean>,
): { loopGuard: Partial<LoopGuardConfig>; errors: string[] } {
  const loopGuard: Partial<LoopGuardConfig> = {};
  const errors: string[] = [];
  for (const [key, flag] of LOOP_GUARD_FLAGS) {
    const raw = flags[flag];
    if (raw === undefined) continue;
    const value = parsePositiveInt(raw);
    if (value === undefined) {
      errors.push(`--${flag} must be a positive integer`);
      continue;
    }
    loopGuard[key] = value;
  }
  return { loopGuard, errors };
}

export function parseProviderTimeoutFlag(
  flags: Record<string, string | boolean>,
): { timeoutMs?: number; error?: string } {
  const raw = flags["provider-timeout-ms"];
  if (raw === undefined) return {};
  const value = parsePositiveInt(raw);
  if (value === undefined) {
    return {
      error: "--provider-timeout-ms must be a positive integer (milliseconds)",
    };
  }
  return { timeoutMs: value };
}

export function mergeLoopGuardConfig(
  config: Partial<LoopGuardConfig> | undefined,
  flags: Partial<LoopGuardConfig>,
): Partial<LoopGuardConfig> {
  return { ...(config ?? {}), ...flags };
}
