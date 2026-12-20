/**
 * Reduced-motion / animations preference resolution.
 *
 * Precedence (highest first):
 *   1. `DIRGHA_REDUCE_MOTION` truthy  → animations off
 *   2. explicit `config.animations`   → honoured
 *   3. `DIRGHA_ANIMATIONS` env value  → honoured
 *   4. default                        → animations on
 *
 * The config loader already folds env overrides into `config.animations`,
 * so the env checks here are a fallback for components mounted directly
 * (tests, embedders) with a partial config object.
 */

export interface MotionConfigLike {
  animations?: boolean;
}

function parseBooleanEnv(value: string | undefined): boolean | undefined {
  if (value === undefined) return undefined;
  const normalized = value.trim().toLowerCase();
  if (
    normalized === "1" ||
    normalized === "true" ||
    normalized === "on" ||
    normalized === "yes"
  ) {
    return true;
  }
  if (
    normalized === "0" ||
    normalized === "false" ||
    normalized === "off" ||
    normalized === "no"
  ) {
    return false;
  }
  return undefined;
}

export function resolveAnimations(
  config?: MotionConfigLike,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (parseBooleanEnv(env["DIRGHA_REDUCE_MOTION"]) === true) return false;
  if (typeof config?.animations === "boolean") return config.animations;
  const envAnimations = parseBooleanEnv(env["DIRGHA_ANIMATIONS"]);
  if (envAnimations !== undefined) return envAnimations;
  return true;
}

export function isReducedMotion(env: NodeJS.ProcessEnv = process.env): boolean {
  return parseBooleanEnv(env["DIRGHA_REDUCE_MOTION"]) === true;
}
