/**
 * Sandbox policy — the single place tool-execution containment intent is
 * resolved. Before this module the intent was split across a config field
 * (`sandbox`), a `/sandbox` slash command, an ad-hoc env read inside the
 * tool executor, and a hard-coded `networkAllowed: mode !== "strict"` in
 * the shell tool, which together meant:
 *
 *   - `auto` silently fell back to UNSANDBOXED execution when no real
 *     adapter was available (only `strict` failed closed), and
 *   - `auto` always allowed network, with no way to say otherwise.
 *
 * The policy resolved here is what spawning tools (shell, git) enforce:
 *
 *   mode "off"    — no containment; direct spawn (default, unchanged).
 *   mode "auto"   — run through the platform sandbox adapter
 *                   (bwrap/landlock on Linux, Seatbelt on macOS). FAIL
 *                   CLOSED: if no real adapter is available the command
 *                   is refused, never run uncontained. Network is DENIED
 *                   by default; `networkAllowed` is the explicit opt-in.
 *   mode "strict" — like "auto", but network is always denied, even if an
 *                   allow was requested in a lower-precedence layer.
 *
 * Resolution precedence, per field: explicit option > environment >
 * default. Environment: DIRGHA_SANDBOX_MODE (off|auto|strict) and
 * DIRGHA_SANDBOX_NETWORK (allow|deny|true|false|1|0). An unrecognised
 * mode from a legacy caller (including a missing/undefined mode from a
 * pre-policy ToolContext) resolves to "off" — the historical default —
 * while the CLI layer validates `--sandbox` strictly and exits on a bad
 * value rather than letting it degrade to "off" there.
 */

import {
  adapterTier,
  isKnownSandboxPlatform,
  type SandboxAdapter,
} from "./iface.js";
import {
  parseEgressPolicy,
  type EgressPolicy,
  type EgressPolicyInput,
} from "./egress.js";

/**
 * User-controlled sandbox mode. `off` runs commands with no containment
 * (default — backwards compatible). `auto` confines spawning tools to
 * the cwd via the platform sandbox adapter and fails closed when none
 * is available; network denied unless explicitly allowed. `strict` is
 * `auto` with network always denied.
 */
export type SandboxMode = "off" | "auto" | "strict";

export interface SandboxPolicy {
  mode: SandboxMode;
  /**
   * Whether a sandboxed command may use the network. Only meaningful in
   * mode "auto" with an explicit opt-in; always false in "off"/"strict"
   * after resolution.
   */
  networkAllowed: boolean;
  /**
   * Optional egress allowlist. Default-deny by construction; attached only
   * when explicitly configured or supplied through the environment.
   */
  egress?: EgressPolicy;
}

export const DEFAULT_SANDBOX_POLICY: SandboxPolicy = {
  mode: "off",
  networkAllowed: false,
};

export const SANDBOX_MODES: readonly SandboxMode[] = ["off", "auto", "strict"];

export function isSandboxMode(value: unknown): value is SandboxMode {
  return value === "off" || value === "auto" || value === "strict";
}

/**
 * Parse a DIRGHA_SANDBOX_NETWORK-style value. Returns undefined for
 * anything unrecognised so the caller falls back to the deny default —
 * an unparseable network setting must narrow, never widen.
 */
export function parseSandboxNetwork(
  value: string | boolean | undefined,
): boolean | undefined {
  if (value === undefined) return undefined;
  if (typeof value === "boolean") return value;
  switch (value.trim().toLowerCase()) {
    case "allow":
    case "allowed":
    case "true":
    case "1":
    case "yes":
      return true;
    case "deny":
    case "denied":
    case "false":
    case "0":
    case "no":
      return false;
    default:
      return undefined;
  }
}

export interface ResolveSandboxPolicyInput {
  mode?: string | SandboxMode;
  networkAllowed?: boolean;
  /** Explicit egress policy (validated here, at configuration time). */
  egress?: EgressPolicyInput;
  env?: Record<string, string | undefined>;
}

function resolveEgress(
  input: ResolveSandboxPolicyInput,
  env: Record<string, string | undefined>,
): EgressPolicy | undefined {
  const explicit = input.egress;
  const envAllow = env.DIRGHA_SANDBOX_EGRESS_ALLOW;
  const envLoopback = env.DIRGHA_SANDBOX_EGRESS_LOOPBACK;
  if (explicit === undefined && envAllow === undefined && envLoopback === undefined) {
    return undefined;
  }
  // Invalid entries throw here, before any command is built - never inside
  // an adapter's exec path.
  if (explicit !== undefined) return parseEgressPolicy(explicit);
  return parseEgressPolicy({ allow: envAllow, loopback: envLoopback });
}

/**
 * Resolve a policy from explicit options over the environment over the
 * default ("off", network denied). Normalisation guarantees: "strict"
 * and "off" always resolve networkAllowed=false; "auto" resolves false
 * unless an explicit/env allow was given.
 */
export function resolveSandboxPolicy(
  input: ResolveSandboxPolicyInput = {},
): SandboxPolicy {
  const env = input.env ?? process.env;
  const rawMode = input.mode ?? env.DIRGHA_SANDBOX_MODE;
  const mode: SandboxMode = isSandboxMode(rawMode) ? rawMode : "off";
  const egress = resolveEgress(input, env);
  let networkAllowed = false;
  if (mode === "auto") {
    networkAllowed =
      input.networkAllowed ??
      parseSandboxNetwork(env.DIRGHA_SANDBOX_NETWORK) ??
      false;
  }
  const policy: SandboxPolicy = { mode, networkAllowed };
  if (egress !== undefined) policy.egress = egress;
  return policy;
}

/**
 * The policy a ToolContext carries. New callers set `sandboxPolicy`
 * directly; legacy contexts only have `sandboxMode` (possibly undefined
 * in a pre-policy caller, which historically meant "off"). Deriving
 * through the resolver keeps both shapes on the same fail-closed,
 * network-denied-by-default semantics. The environment is deliberately
 * NOT consulted here: the executor resolves env once and stamps the
 * resolved policy onto every context it builds.
 */
export function policyFromContext(ctx: {
  sandboxPolicy?: SandboxPolicy;
  sandboxMode?: SandboxMode;
}): SandboxPolicy {
  if (ctx.sandboxPolicy) {
    return resolveSandboxPolicy({
      mode: ctx.sandboxPolicy.mode,
      networkAllowed: ctx.sandboxPolicy.networkAllowed,
      egress: ctx.sandboxPolicy.egress,
      env: {},
    });
  }
  return resolveSandboxPolicy({ mode: ctx.sandboxMode, env: {} });
}

export function isSandboxEnabled(policy: SandboxPolicy): boolean {
  return policy.mode !== "off";
}

/**
 * A sandbox counts as usable containment only when an adapter exists, is
 * not the honest-label noop, and reports itself available. Windows
 * (no JobObject helper yet) and Linux without bwrap/landlock therefore
 * resolve to "not ready" — the caller must refuse, not spawn directly.
 */
export async function sandboxReady(
  adapter: SandboxAdapter | null | undefined,
): Promise<boolean> {
  if (!adapter || adapter.platform === "noop") return false;
  if (!isKnownSandboxPlatform(adapter.platform)) return false;
  try {
    // Unknown explicit tier throws; treat as not ready (fail closed).
    const tier = adapterTier(adapter);
    if (tier === "off") return false;
    return (await adapter.available()) === true;
  } catch {
    return false;
  }
}

/**
 * Refusal text for an enabled policy with no usable sandbox. Kept in one
 * place so shell and git refuse in identical words; the "strict" prefix
 * is preserved verbatim because existing tests and docs key on it.
 */
export function sandboxRefusal(
  policy: SandboxPolicy,
  adapter: SandboxAdapter | null | undefined,
): string {
  const detected = adapter?.platform ?? "none";
  const lead =
    policy.mode === "strict"
      ? "Strict sandbox mode refused execution"
      : "Sandbox mode refused execution";
  return (
    `${lead}: sandbox mode "${policy.mode}" is enabled but no real OS sandbox ` +
    `is available on this host (detected: ${detected}). The command was NOT run ` +
    `uncontained. Install bubblewrap (Linux), use sandbox-exec (macOS), ` +
    `or switch sandbox mode to "off" (config ` + "`sandbox`" +
    `, --sandbox=off, or /sandbox off).`
  );
}
