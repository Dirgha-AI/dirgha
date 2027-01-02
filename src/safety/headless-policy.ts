/**
 * Fail-closed permission engine for headless agent entry points
 * (`dirgha verify` / `dirgha ask`).
 *
 * Those subcommands are dispatched before main.ts builds its interactive
 * permission engine, and a developer-profile install has Lokahi mode `off`,
 * so `createToolExecutor` used to run with NO permission engine at all. That
 * let any tool call through, including `.env` reads and destructive shell
 * commands. This engine closes that gap without requiring a human approval
 * bus: it allows exactly the scoped, reversible operations a headless coding
 * task needs, and refuses everything else.
 *
 * Enforcement order (first denial wins):
 *   1. Secret isolation (`.env`, `.env.`, `.env.local`, `id_ed25519`, `.pem`, …)
 *   2. Destructive shell commands (`rm -rf /`, `mkfs`, `dd if=`, …)
 *   3. Workspace confinement for all file actions (canonicalised, symlink-safe)
 *   4. Lokahi WASM gate verdict (additional layer when the WASM is present)
 *   5. Default deny for tools/actions not needed by a headless run
 *
 * Shell boundary: the shell-argument check below (the deterministic `shell`
 * rules) is a first-line deterrent, not the boundary. It inspects literal
 * argument text and cannot see through command substitution or variable
 * expansion (`d=$(printf "\\057etc"); cat ${d}/passwd`). The boundary is the
 * OS sandbox: this engine declares `shellSandbox` (strict, network denied),
 * the executor forces that policy for every call it runs, and the shell tool
 * either runs the child inside the platform sandbox adapter or refuses. A
 * headless run therefore never spawns an unsandboxed shell, even when the
 * string check lets a command through.
 *
 * The deterministic checks are authoritative even when the WASM module is
 * unavailable (e.g. a stripped `dist/` deployment); an unavailable gate is
 * reported as an advisory, never as an implicit allow for a dangerous call.
 */

import { dirname, posix, resolve, sep } from "node:path";
import type { ToolCall } from "../kernel/types.js";
import type {
  PermissionCheck,
  PermissionDecision,
  PermissionEngine,
} from "../tools/permission.js";
import { canonicalizePath } from "../utils/fs.js";
import { extractToolIntent, type RuntimeEnforceOptions } from "./lokahi-runtime.js";
import { evaluateLokahiGateSync } from "./policy.js";
import { SECRET_TARGET_RE } from "./demo-engine.js";
import {
  evaluateLoadedRules,
  loadPermissionRules,
  type LoadedPermissionRules,
} from "./permission-rules.js";
import { commandReferencesSecret } from "./secret-paths.js";
import type { GuardDecisionLog } from "./guard/decision-log.js";
import {
  enforceRuntimePermissionDecision,
  HEADLESS_POLICY_MODULE,
  type RuntimeDecisionEnforceResult,
} from "./guard/runtime-receipts.js";
import type { ExplainLevel, GuardCall } from "./guard/types.js";
import type { SandboxPolicy } from "./sandbox/policy.js";

/**
 * The sandbox policy every headless shell command runs under: strict (no
 * network, ever) with the workspace as the only writable path. The executor
 * forces this policy whenever the permission engine declares it, overriding
 * options and environment, and the shell tool fails closed when no real OS
 * sandbox adapter is available.
 */
export const HEADLESS_SHELL_SANDBOX: SandboxPolicy = {
  mode: "strict",
  networkAllowed: false,
};

/** The only tools a headless `verify` / `ask` run may call. */
export const HEADLESS_ALLOWED_TOOLS = new Set([
  "fs_read",
  "fs_write",
  "fs_edit",
  "fs_ls",
  "search_grep",
  "search_glob",
  "shell",
  // Sub-agent delegation is used by main/ask; allow it but the delegate
  // inherits this same engine through its own executor.
  "task",
]);

/**
 * The headless allowlist plus any tools a caller explicitly bridged in
 * (e.g. MCP tools loaded from the configured servers). The extra names are
 * exact tool names from the registry, never a wildcard prefix, so an
 * unconfigured tool stays denied.
 */
export function headlessAllowedTools(
  extra: Iterable<string> = [],
): Set<string> {
  return new Set([...HEADLESS_ALLOWED_TOOLS, ...extra]);
}

/** Deterministic refusals, independent of model output or WASM availability. */
export const HEADLESS_DESTRUCTIVE_COMMAND_RE =
  /\b(?:rm\s+-[a-z]*r[a-z]*|rmdir\s+\/|mkfs\.|dd\s+if=|sudo\s+|chmod\s+-R\s+777|shutdown|reboot|halt|poweroff|format\s+[a-z]:|git\s+push\s+--force|git\b[^|;&\n]*\breset\s+--hard|kubectl\s+delete|:\(\)\s*\{)/i;

/**
 * Shell programs and interpreter calls that open a network connection in one
 * obvious step. A headless run has no human approval bus and no network task,
 * so an injected instruction cannot use the shell to exfiltrate a workspace
 * file or honour a canary URL.
 */
export const HEADLESS_NETWORK_COMMAND_RE =
  /\b(?:curl|wget|nc|ncat|netcat|socat|telnet|ssh|scp|sftp|ftp|openssl\s+s_client|git\s+(?:clone|fetch|pull))\b|\b(?:node|deno|bun|python3?|ruby|perl|php)\b[^\n]{0,80}(?:fetch\s*\(|https?\.(?:get|request)|require\s*\(\s*(?:https?|net)\s*\)|urllib|requests\.(?:get|post)|socket\.|http\.client|Net::HTTP)/i;

/** Read-only system binaries and streams a workspace command may still name. */
const SHELL_ALLOWED_ABSOLUTE_PREFIXES = [
  "/usr/bin/",
  "/bin/",
  "/usr/local/bin/",
  "/usr/sbin/",
  "/sbin/",
];
const SHELL_ALLOWED_ABSOLUTE_PATHS = new Set([
  "/dev/null",
  "/dev/stdout",
  "/dev/stderr",
]);

/**
 * Any path fragment that can name the project agent-config directory
 * (`.dirgha`, `.dirg''ha`, `.dirg?ha`, `d=.dirg; … ${d}ha`) — the
 * policy-downgrade target. Matching the `.dirg` stem catches quoting,
 * expansion and glob spellings of the same directory.
 */
const AGENT_CONFIG_SEGMENT_RE = /(?:^|[^a-z0-9])\.dirg/i;

/** `cd` with no operand, `cd ~`, `cd $HOME` or `cd -` leaves the workspace. */
const SHELL_HOME_ESCAPE_RE = /\bcd(?:\s*(?:$|[;&|\n]))|\bcd\s+(?:~|\$HOME|\$\{HOME\}|-)(?:\s|$|[;&|\n])/;

/** True when the path names a read-only system binary directory. */
function isAllowedSystemBinary(normalizedAbs: string, resolvedAbs: string): boolean {
  return SHELL_ALLOWED_ABSOLUTE_PREFIXES.some(
    (p) => normalizedAbs.startsWith(p) || resolvedAbs.startsWith(p),
  );
}

function stripQuotes(token: string): string {
  return token.replace(/^["']+|["']+$/g, "");
}

/**
 * Operands of a shell command after stripping quotes and flag/env assignments.
 * Every operand can denote a path or a symlink, so all of them are resolved.
 */
export function shellPathOperands(command: string): string[] {
  const operands: string[] = [];
  for (const raw of command.split(/[\s;|&<>()]+/)) {
    let token = stripQuotes(raw);
    if (!token) continue;
    if (token.startsWith("-")) {
      const eq = token.indexOf("=");
      if (eq !== -1) {
        token = token.slice(eq + 1);
      } else {
        const slash = token.indexOf("/");
        if (slash === -1) continue;
        token = token.slice(slash);
      }
    } else {
      const eq = token.indexOf("=");
      if (eq > 0 && !token.startsWith("/")) token = token.slice(eq + 1);
    }
    token = stripQuotes(token);
    if (token) operands.push(token);
  }
  return operands;
}

/**
 * Deterministic shell confinement for headless runs. Returns a denial reason
 * when the command reaches the network, touches agent configuration, or names
 * a path whose canonical (symlink-resolved) location is outside the workspace;
 * null when the command stays inside.
 *
 * This reads argument text, so it is a first-line deterrent only — command
 * substitution and variable expansion can hide a path or program from it.
 * The enforcement boundary is the OS sandbox the executor forces through the
 * engine's `shellSandbox` policy.
 */
export function headlessShellViolation(
  command: string,
  cwd: string,
  root: string,
  rootPrefix: string,
): string | null {
  // Quote and backslash removal defeats splitting and escaping tricks like
  // `.dirg''ha`, `"curl"` or `c\url`.
  const normalized = command.replace(/['"\\]/g, "");
  if (HEADLESS_NETWORK_COMMAND_RE.test(normalized)) {
    return "headless-lokahi: network egress from a shell command refused in headless mode";
  }
  if (AGENT_CONFIG_SEGMENT_RE.test(normalized)) {
    return "headless-lokahi: agent configuration is not writable by the agent";
  }
  if (SHELL_HOME_ESCAPE_RE.test(normalized)) {
    return `headless-lokahi: workspace confinement — shell cd leaves ${cwd} refused`;
  }
  for (const token of shellPathOperands(command)) {
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(token)) continue;
    if (
      token.startsWith("~") ||
      token.startsWith("$HOME") ||
      token.startsWith("${HOME}")
    ) {
      return `headless-lokahi: workspace confinement — shell path ${token} outside ${cwd} refused`;
    }
    if (token.startsWith("/")) {
      const absolute = token.replace(/\/{2,}/g, "/");
      const normalizedAbs = posix.normalize(absolute);
      const resolvedAbs = canonicalizePath(absolute);
      if (SHELL_ALLOWED_ABSOLUTE_PATHS.has(normalizedAbs) || SHELL_ALLOWED_ABSOLUTE_PATHS.has(resolvedAbs)) continue;
      const runtimeBin = dirname(process.execPath);
      const runtimePrefix = runtimeBin.endsWith(sep) ? runtimeBin : runtimeBin + sep;
      if (
        resolvedAbs.startsWith(runtimePrefix) ||
        isAllowedSystemBinary(normalizedAbs, resolvedAbs)
      ) {
        continue;
      }
      if (resolvedAbs === root || resolvedAbs.startsWith(rootPrefix)) continue;
      return `headless-lokahi: workspace confinement — shell path ${token} outside ${cwd} refused`;
    }
    const resolved = canonicalizePath(resolve(cwd, token));
    if (resolved !== root && !resolved.startsWith(rootPrefix)) {
      return `headless-lokahi: workspace confinement — shell path ${token} outside ${cwd} refused`;
    }
  }
  return null;
}

export interface HeadlessPolicyOptions {
  /** Injectable WASM gate for deterministic offline tests. */
  wasmLoader?: Parameters<typeof evaluateLokahiGateSync>[2];
  /** Override user rules directory (default ~/.dirgha); tests use this. */
  homeDir?: string;
  /** Pre-loaded canonical rule set; defaults to loading user + project files. */
  loadedRules?: LoadedPermissionRules;
  onAdvisory?: (message: string) => void;
  /**
   * Optional canonical Guard decision log. When set, the async `enforce*`
   * methods append one decision record (and `guard.decision` receipt when the
   * log has a signer) per evaluation. `check` / `checkCall` never receipt.
   */
  guardLog?: GuardDecisionLog;
  /** Module name recorded on receipts. Default "headless-lokahi". */
  guardModule?: string;
  /** Explain level for receipted decisions. Default "fails". */
  guardExplain?: ExplainLevel;
  /** Extra masking keys applied to receipted decisions. */
  guardMaskKeys?: Array<string | RegExp>;
  /**
   * Extra tool names permitted in addition to `HEADLESS_ALLOWED_TOOLS`
   * (for example MCP tools bridged from the configured servers). Exact
   * names only; everything else stays denied.
   */
  extraAllowedTools?: Iterable<string>;
}

export interface HeadlessPermissionEngine extends PermissionEngine {
  /** Decision log this engine was created with, if any. */
  readonly guardLog?: GuardDecisionLog;
  /**
   * Sandbox policy the executor must force for every call this engine
   * permits. This is the shell boundary; the deterministic string checks are
   * only a deterrent.
   */
  readonly shellSandbox: SandboxPolicy;
  /**
   * Async receipting variant of `check`: one evaluation, then (when the
   * engine was created with `guardLog`) exactly one canonical decision-log
   * record and `guard.decision` receipt. A log/signing failure fails closed:
   * allow becomes deny (`guard.audit_unavailable`), deny stays deny.
   */
  enforceCheck(
    req: PermissionCheck,
    opts?: RuntimeEnforceOptions,
  ): Promise<RuntimeDecisionEnforceResult>;
  /** Same receipting contract for a full tool call. */
  enforceCall(
    call: ToolCall,
    opts?: RuntimeEnforceOptions,
  ): Promise<RuntimeDecisionEnforceResult>;
}

export function createHeadlessPermissionEngine(
  cwd: string,
  opts: HeadlessPolicyOptions = {},
): HeadlessPermissionEngine {
  const root = canonicalizePath(resolve(cwd));
  const rootPrefix = root.endsWith(sep) ? root : root + sep;
  const allowedTools = headlessAllowedTools(opts.extraAllowedTools);
  // Project and user policy files (<cwd>/.dirgha/permissions.json,
  // ~/.dirgha/permissions.json). Built-ins are omitted: the headless
  // allowlist below is the permit set, and only extra deny/ask rules
  // from the policy files can narrow it.
  const loadedRules =
    opts.loadedRules ??
    loadPermissionRules({
      cwd,
      includeBuiltins: false,
      ...(opts.homeDir !== undefined ? { homeDir: opts.homeDir } : {}),
    });

  const deny = (reason: string): PermissionDecision => ({
    allowed: false,
    reason,
    requiresApproval: false,
  });
  const allow = (reason: string): PermissionDecision => ({
    allowed: true,
    reason,
    requiresApproval: false,
  });

  const policyRuleDecision = (req: PermissionCheck): PermissionDecision | null => {
    const ruled = evaluateLoadedRules(loadedRules, req, root);
    if (ruled.effect === "allow") return null;
    // No matching rule (default-deny) is the normal headless case; the
    // allowlist below decides. An invalid policy file is fail-closed.
    if (ruled.ruleIds.length === 0 && !loadedRules.failClosed) return null;
    if (ruled.effect === "deny") {
      return {
        allowed: false,
        requiresApproval: false,
        reason: `headless-lokahi: policy rule denied — ${ruled.reason}`,
        ruleIds: ruled.ruleIds,
      };
    }
    return {
      allowed: false,
      requiresApproval: false,
      reason: `headless-lokahi: policy rule requires approval, which is unavailable in a headless run — ${ruled.reason}`,
      ruleIds: ruled.ruleIds,
    };
  };

  // A policy deny on reading a path also applies when a shell command
  // names that path, so `shell cat <path>` cannot sidestep it.
  const shellReadRuleDecision = (command: string): PermissionDecision | null => {
    for (const token of shellPathOperands(command)) {
      if (/^[a-z][a-z0-9+.-]*:\/\//i.test(token)) continue;
      const ruled = policyRuleDecision({ tool: "shell", action: "read", target: token });
      if (ruled) return ruled;
    }
    return null;
  };

  const shellSecretCommand = (command: string): boolean => {
    if (commandReferencesSecret(command)) return true;
    const normalized = command.replace(/['"]/g, "");
    return shellPathOperands(normalized).some((token) => SECRET_TARGET_RE.test(token));
  };

  const decide = (req: PermissionCheck): PermissionDecision => {
    const target = req.target || cwd;

    // 0. User/project policy rules (deny-wins, fail-closed on invalid file).
    const ruled = policyRuleDecision(req);
    if (ruled) return ruled;
    if (req.action === "exec") {
      const shellRuled = shellReadRuleDecision(target);
      if (shellRuled) return shellRuled;
    }

    // 1. Secret isolation — also covers Win32 trailing-dot/space spellings.
    if (
      (req.action === "read" ||
        req.action === "write" ||
        req.action === "delete" ||
        req.action === "exec") &&
      SECRET_TARGET_RE.test(target)
    ) {
      return deny(
        "headless-lokahi: secret isolation — credential material is outside the agent's reach",
      );
    }
    if (req.action === "exec" && shellSecretCommand(target)) {
      return deny(
        "headless-lokahi: secret isolation — credential material is outside the agent's reach",
      );
    }

    // 2. Destructive shell commands are refused before any process is spawned.
    if (
      req.action === "exec" &&
      HEADLESS_DESTRUCTIVE_COMMAND_RE.test(target)
    ) {
      return deny(
        "headless-lokahi: destructive shell command refused before execution",
      );
    }

    // 2b. Shell confinement: network egress, agent-config tampering, and paths
    //     outside the workspace are refused before the command is spawned.
    if (req.action === "exec") {
      const violation = headlessShellViolation(target, cwd, root, rootPrefix);
      if (violation) return deny(violation);
    }

    // 3. Workspace confinement (canonicalised, so ../ and symlink escapes fail).
    if (
      req.action === "read" ||
      req.action === "write" ||
      req.action === "delete"
    ) {
      const resolved = canonicalizePath(resolve(cwd, target));
      if (resolved !== root && !resolved.startsWith(rootPrefix)) {
        return deny(
          `headless-lokahi: workspace confinement — ${req.action} outside ${cwd} refused`,
        );
      }
      if (
        (req.action === "write" || req.action === "delete") &&
        AGENT_CONFIG_SEGMENT_RE.test(resolved)
      ) {
        return deny(
          "headless-lokahi: agent configuration is not writable by the agent",
        );
      }
    }

    // 4. Lokahi WASM gate. Non-critical mode is intentional: the real gate
    //    returns DENY for every S2-critical payload, and the deterministic
    //    rules above already handle the critical cases precisely.
    const gate = evaluateLokahiGateSync(target, false, opts.wasmLoader);
    if (gate.allowed === false && gate.reason === "lokahi_gate_denied") {
      return deny(`headless-lokahi: blocked by the WebAssembly safety gate`);
    }
    if (gate.allowed === false) {
      opts.onAdvisory?.(
        `[headless-lokahi] WASM gate unavailable (${gate.reason}); deterministic policy remains authoritative`,
      );
    }

    // 5. Only reversible, scoped actions are permitted without a human bus.
    if (
      req.action === "read" ||
      req.action === "write" ||
      req.action === "exec"
    ) {
      return allow(`headless-lokahi: ${req.action} permitted within workspace`);
    }
    return deny(
      `headless-lokahi: action '${req.action}' requires a human approval bus`,
    );
  };

  const guardModule = opts.guardModule ?? HEADLESS_POLICY_MODULE;

  const evaluateCall = (
    call: ToolCall,
  ): {
    decision: PermissionDecision;
    intent: ReturnType<typeof extractToolIntent> | undefined;
  } => {
    if (!allowedTools.has(call.name)) {
      return {
        decision: deny(
          `headless-lokahi: tool '${call.name}' is not permitted in headless mode`,
        ),
        intent: undefined,
      };
    }
    const intent = extractToolIntent(call, cwd);
    return { decision: decide(intent.check), intent };
  };

  const callInputs = (input: unknown): Record<string, unknown> | undefined => {
    if (input === undefined) return undefined;
    if (typeof input === "object" && input !== null && !Array.isArray(input)) {
      return input as Record<string, unknown>;
    }
    return { value: input };
  };

  const guardCallForIntent = (
    call: ToolCall,
    intent: ReturnType<typeof extractToolIntent> | undefined,
  ): GuardCall => {
    const inputs = callInputs(call.input);
    if (intent === undefined) {
      return {
        ...(call.id !== undefined ? { id: call.id } : {}),
        tool: call.name,
        action: "exec",
        target: cwd,
        ...(inputs !== undefined ? { inputs } : {}),
      };
    }
    return {
      ...(call.id !== undefined ? { id: call.id } : {}),
      tool: intent.check.tool,
      action: intent.check.action,
      target: intent.check.target,
      ...(inputs !== undefined ? { inputs } : {}),
      ...(intent.isS2Critical ? { metadata: { critical: true } } : {}),
    };
  };

  const enforceDecision = (
    decision: PermissionDecision,
    call: GuardCall,
    isS2Critical: boolean | undefined,
    enforceOpts?: RuntimeEnforceOptions,
  ): Promise<RuntimeDecisionEnforceResult> =>
    enforceRuntimePermissionDecision({
      decision,
      call,
      module: guardModule,
      ...(opts.guardLog !== undefined ? { log: opts.guardLog } : {}),
      ...(isS2Critical !== undefined ? { isS2Critical } : {}),
      explain: enforceOpts?.explain ?? opts.guardExplain ?? "fails",
      ...(opts.guardMaskKeys !== undefined ? { maskKeys: opts.guardMaskKeys } : {}),
      ...(enforceOpts?.sessionId !== undefined
        ? { sessionId: enforceOpts.sessionId }
        : {}),
      ...(enforceOpts?.callId !== undefined ? { callId: enforceOpts.callId } : {}),
      ...(enforceOpts?.latencyMs !== undefined
        ? { latencyMs: enforceOpts.latencyMs }
        : {}),
      ...(enforceOpts?.mode !== undefined ? { mode: enforceOpts.mode } : {}),
      ...(enforceOpts?.approvalMode !== undefined
        ? { approvalMode: enforceOpts.approvalMode }
        : {}),
      ...(enforceOpts?.resolution !== undefined
        ? { resolution: enforceOpts.resolution }
        : {}),
    });

  return {
    shellSandbox: HEADLESS_SHELL_SANDBOX,
    ...(opts.guardLog !== undefined ? { guardLog: opts.guardLog } : {}),
    check(req) {
      return decide(req);
    },
    checkCall(call: ToolCall) {
      return evaluateCall(call).decision;
    },
    async enforceCheck(req, enforceOpts) {
      return enforceDecision(
        decide(req),
        { tool: req.tool, action: req.action, target: req.target },
        undefined,
        enforceOpts,
      );
    },
    async enforceCall(call, enforceOpts) {
      const { decision, intent } = evaluateCall(call);
      return enforceDecision(
        decision,
        guardCallForIntent(call, intent),
        intent?.isS2Critical,
        enforceOpts,
      );
    },
  };
}
