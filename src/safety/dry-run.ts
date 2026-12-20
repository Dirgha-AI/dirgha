/**
 * safety/dry-run.ts — the global dry-run switch and fail-closed dispatch gate.
 *
 * A risky flow (spend, send, deploy, dispatch, git write, ...) has three ways
 * to run:
 *
 *   1. normal        — `DRY_RUN` is unset; the real adapter runs.
 *   2. dry-run       — `DRY_RUN` is set (or the flow's own flag is passed); the
 *                      caller prints a plan and dispatches nothing.
 *   3. explicit real — `DRY_RUN` is set but both the call site asks for a real
 *                      dispatch (`override: true`) and the operator allows it
 *                      (`DRY_RUN_OVERRIDE=1` or `DRY_RUN_OVERRIDE=<kind>`).
 *
 * The guard is deliberately two-key: a bug in a caller cannot silently turn a
 * dry-run into a real spend/send/deploy. `assertRealDispatchAllowed` is called
 * at the adapter boundary (the last line before the transport), not only at the
 * command entry point, so every path to the effect passes through it.
 *
 * Licensed under the Apache License, Version 2.0.
 */

/** Primary switch. `DRY_RUN=1` turns every risky flow into a plan. */
export const DRY_RUN_ENV = "DRY_RUN";
/** Alias accepted for callers that namespace their environment. */
export const DIRGHA_DRY_RUN_ENV = "DIRGHA_DRY_RUN";
/** Operator override. `1`/`all` allows every kind; a comma list allows kinds. */
export const DRY_RUN_OVERRIDE_ENV = "DRY_RUN_OVERRIDE";

/** The risky dispatch classes the gate knows about. */
export type RiskyDispatchKind =
  | "spend"
  | "mail-send"
  | "deploy"
  | "fleet-dispatch"
  | "git-commit";

export const RISKY_DISPATCH_KINDS: readonly RiskyDispatchKind[] = Object.freeze([
  "spend",
  "mail-send",
  "deploy",
  "fleet-dispatch",
  "git-commit",
]);

const TRUTHY = new Set(["1", "true", "yes", "on"]);

/** Parse a boolean-ish environment value the same way everywhere. */
export function isTruthyFlag(value: string | undefined | null): boolean {
  if (typeof value !== "string") return false;
  return TRUTHY.has(value.trim().toLowerCase());
}

/** True when the environment asks for dry-run behaviour. */
export function dryRunRequested(env: NodeJS.ProcessEnv = process.env): boolean {
  return isTruthyFlag(env[DRY_RUN_ENV]) || isTruthyFlag(env[DIRGHA_DRY_RUN_ENV]);
}

/**
 * True when the operator allowed a real dispatch of `kind` while `DRY_RUN` is
 * on. `DRY_RUN_OVERRIDE=1|true|all|yes` allows every kind; a comma list such as
 * `DRY_RUN_OVERRIDE=deploy,spend` allows only those kinds.
 */
export function dryRunOverrideFor(
  kind: RiskyDispatchKind,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const raw = env[DRY_RUN_OVERRIDE_ENV];
  if (typeof raw !== "string") return false;
  for (const token of raw.split(",")) {
    const value = token.trim().toLowerCase();
    if (!value) continue;
    if (value === "1" || value === "true" || value === "all" || value === "yes") return true;
    if (value === kind) return true;
  }
  return false;
}

/** Options shared by the gate helpers. */
export interface DispatchGate {
  /** The call site explicitly asks for the real adapter. Still needs the env override. */
  override?: boolean;
  /** Injectable environment for tests. Default: process.env. */
  env?: NodeJS.ProcessEnv;
}

/** The one question every risky adapter asks before touching its transport. */
export function realDispatchAllowed(
  kind: RiskyDispatchKind,
  gate: DispatchGate = {},
): boolean {
  if (!dryRunRequested(gate.env)) return true;
  return gate.override === true && dryRunOverrideFor(kind, gate.env);
}

/** Refusal raised by an adapter that was asked to dispatch for real in dry-run. */
export class DryRunRefusalError extends Error {
  readonly code = "DRY-RUN-REFUSED";
  constructor(
    readonly kind: RiskyDispatchKind,
    message?: string,
  ) {
    super(
      message ??
        `${"DRY-RUN-REFUSED"}: '${kind}' dispatch is refused because DRY_RUN is set; ` +
          `unset DRY_RUN, or pass an explicit override with DRY_RUN_OVERRIDE=${kind}`,
    );
    this.name = "DryRunRefusalError";
  }
}

/** Fail-closed guard: throws unless a real dispatch is allowed. */
export function assertRealDispatchAllowed(
  kind: RiskyDispatchKind,
  gate: DispatchGate = {},
): void {
  if (!realDispatchAllowed(kind, gate)) throw new DryRunRefusalError(kind);
}

/**
 * Decide whether a flow should print a plan instead of dispatching.
 *
 * `explicit` is the flow's own flag (`--dry-run`, `dryRun: true`, ...):
 *   - true  → always plan;
 *   - false → never plan here; the adapter guard still refuses under DRY_RUN;
 *   - undefined → plan when DRY_RUN is on and no override allows this kind.
 */
export function shouldPlanDispatch(
  explicit: boolean | undefined,
  kind: RiskyDispatchKind,
  gate: DispatchGate = {},
): boolean {
  if (explicit === true) return true;
  if (explicit === false) return false;
  return dryRunRequested(gate.env) && !realDispatchAllowed(kind, gate);
}

/** A plan is data, not a side effect: deterministic, serialisable, printable. */
export interface DryRunPlan {
  readonly dryRun: true;
  readonly kind: RiskyDispatchKind;
  readonly summary: string;
  readonly steps: readonly string[];
  /** There is no transport handle in a plan. */
  readonly dispatched: false;
}

export function makeDryRunPlan(
  kind: RiskyDispatchKind,
  summary: string,
  steps: readonly string[],
): DryRunPlan {
  return Object.freeze({
    dryRun: true as const,
    kind,
    summary,
    steps: Object.freeze([...steps]),
    dispatched: false as const,
  });
}

/** Stable, human-readable rendering. No timestamps, so plans are diffable. */
export function renderDryRunPlan(plan: DryRunPlan): string {
  const lines = [`dry-run: ${plan.kind}`, `plan: ${plan.summary}`];
  for (const [index, step] of plan.steps.entries()) {
    lines.push(`  ${index + 1}. ${step}`);
  }
  lines.push("no side effects were performed");
  return lines.join("\n");
}
