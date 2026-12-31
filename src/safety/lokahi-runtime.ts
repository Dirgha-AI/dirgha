/**
 * Unified Lokahi Runtime Gate for TypeScript tool execution.
 *
 * Bridges the tool executor seam to:
 * 1. Real tool payload extraction (shell command, file path, URL, GPU spend/jurisdiction)
 * 2. Toggleable enforcement modes: `off` | `advisory` | `enforce` (fail-closed)
 * 3. Optional signed Lokahi Boundary Manifest tool-policy validation
 * 4. Dual WASM ABI support:
 *    - Canonical `Dirgha-AI/lokahi` `wasm_preflight` (`lokahi_alloc` + `preflight_check`)
 *    - Built-in `lokahi_gate.wasm` (`lokahi_c_abi_evaluate_utf8`, with `lokahi_alloc`/`lokahi_free` when exported)
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { existsSync, readFileSync } from "node:fs";
import type { ToolCall } from "../kernel/types.js";
import type {
  PermissionCheck,
  PermissionDecision,
  PermissionEngine,
} from "../tools/permission.js";
import { DefaultPermissionEngine } from "../tools/permission.js";
import {
  createPolicyEngine,
  evaluateLokahiGateSync,
  type LokahiWasmSyncExports,
} from "./policy.js";
import {
  DEFAULT_MODULES_CONFIG,
  type ModulesConfig,
} from "./modules-config.js";
import { verifyManifestEd25519 } from "./lokahi-crypto.js";
import { evaluateToolArgConstraints } from "./lokahi-conformance.js";
import { checkArnikoToolGuard } from "../security/arniko-hooks.js";
import { isReadOnlyMode, type Mode } from "../context/mode.js";
import { isMutatingToolCall } from "../context/mode-enforcement.js";
import { classifyToolNameAction } from "./tool-classification.js";
import {
  loadPermissionRules,
  type LoadedPermissionRules,
} from "./permission-rules.js";
import type { GuardDecisionLog } from "./guard/decision-log.js";
import {
  enforceRuntimePermissionDecision,
  RUNTIME_PERMISSION_MODULE,
  type RuntimeDecisionEnforceResult,
} from "./guard/runtime-receipts.js";
import type { ExplainLevel, GuardCall } from "./guard/types.js";
import type { DecisionAuditResolution } from "./decision-audit.js";

export interface ExtractedToolIntent {
  check: PermissionCheck;
  isS2Critical: boolean;
  jurisdiction?: string;
  estimatedSpendUsd?: number;
}

const SHELL_TOOLS = new Set([
  "shell",
  "bash",
  "execute_command",
  "run_command",
  "sh",
  "exec",
]);

const READ_TOOLS = new Set([
  "fs_read",
  "fs_ls",
  "search_grep",
  "search_glob",
  "read_file",
  "view",
  "cat",
  "get_file_contents",
  "open_file",
  "ls",
  "list_directory",
  "list_files",
  "grep",
  "glob",
  "kb_search",
  "graph_neighbors",
  "graph_traverse",
  "db_workspace_info",
  "lsp_definition",
  "lsp_references",
  "lsp_hover",
  "lsp_symbols",
  "qmd",
]);

// Savvy computer-use MCP tools: reads only inspect the machine; exec tools
// actuate it and therefore keep the normal approval step.
const SAVVY_READ_TOOLS = new Set([
  "savvy_observe",
  "savvy_decide",
  "savvy_plan",
  "savvy_stop", // emergency stop must never wait behind an approval
]);

const SAVVY_EXEC_TOOLS = new Set([
  "savvy_act",
  "savvy_replay",
]);

const WRITE_TOOLS = new Set([
  "fs_write",
  "fs_edit",
  "transactional_write",
  "str_replace_editor",
  "write_file",
  "edit_file",
  "create_file",
  "save_file",
]);

const DELETE_TOOLS = new Set([
  "fs_delete",
  "delete_file",
  "remove_file",
  "unlink",
]);

const NETWORK_TOOLS = new Set([
  "browser",
  "github",
  "webfetch",
  "websearch",
  "list_mcp_resources",
  "read_mcp_resource",
  "gpu_compute",
  "image_generate",
  "video_generate",
  "audio_generate",
  "http_request",
  "fetch",
  "curl",
  "browse",
]);

function asRecord(input: unknown): Record<string, unknown> {
  return typeof input === "object" && input !== null
    ? (input as Record<string, unknown>)
    : {};
}

function firstString(
  rec: Record<string, unknown>,
  keys: string[],
): string | undefined {
  for (const key of keys) {
    const val = rec[key];
    if (typeof val === "string" && val.trim().length > 0) return val;
  }
  return undefined;
}

const DESTRUCTIVE_SHELL_RE =
  /\b(?:mkfs\.|dd\s+if=|sudo\s+|chmod\s+-R\s+777|git\s+push\s+--force|kubectl\s+delete)|:\(\)\s*\{/i;

const SHUTDOWN_SHELL_RE =
  /(?:^|[|;&]\s*)(?:sudo\s+)?(?:shutdown|reboot|halt|poweroff)\b|\bsystemctl\s+(?:reboot|poweroff|halt)\b|\binit\s+[06]\b/i;

const GIT_RESET_HARD_RE =
  /\bgit\b[^|;&\n]*\breset\s+--hard\b/i;

function isCriticalRemovalTarget(arg: string): boolean {
  const target = arg.replace(/^["']|["']$/g, "");
  if (
    target === "" ||
    target === "." ||
    target === "./" ||
    target === "*" ||
    target === "./*"
  ) {
    return true;
  }
  if (
    target.startsWith("/") ||
    target.startsWith("\\") ||
    /^[A-Za-z]:/.test(target)
  ) {
    return true;
  }
  if (target.startsWith("~") || target.startsWith("$") || target.startsWith("%")) {
    return true;
  }
  return target.split(/[\\/]/).includes("..");
}

function hasDestructiveRecursiveRemoval(command: string): boolean {
  for (const segment of command.split(/&&|\|\||[;|\n]/)) {
    const tokens = segment.trim().split(/\s+/).filter(Boolean);
    let index = 0;
    while (index < tokens.length) {
      const token = tokens[index]!;
      if (
        /^[A-Za-z_][A-Za-z0-9_]*=/.test(token) ||
        ["command", "busybox", "env", "nohup", "doas"].includes(
          token.toLowerCase(),
        )
      ) {
        index++;
        continue;
      }
      break;
    }
    if (index >= tokens.length) continue;
    const program = tokens[index]!
      .replace(/^["']|["']$/g, "")
      .split(/[\\/]/)
      .pop()!
      .toLowerCase();
    if (program !== "rm") continue;
    let recursive = false;
    const targets: string[] = [];
    for (const raw of tokens.slice(index + 1)) {
      const token = raw.replace(/^["']|["']$/g, "");
      if (token === "--no-preserve-root") return true;
      if (token.startsWith("--")) {
        if (token === "--recursive") recursive = true;
        continue;
      }
      if (token.startsWith("-") && token.length > 1) {
        if (/[rR]/.test(token.slice(1))) recursive = true;
        continue;
      }
      targets.push(token);
    }
    if (
      recursive &&
      (targets.length === 0 || targets.some(isCriticalRemovalTarget))
    ) {
      return true;
    }
  }
  return false;
}

function isDestructiveShellCommand(command: string): boolean {
  return (
    DESTRUCTIVE_SHELL_RE.test(command) ||
    SHUTDOWN_SHELL_RE.test(command) ||
    GIT_RESET_HARD_RE.test(command) ||
    hasDestructiveRecursiveRemoval(command)
  );
}

/**
 * Extract the real security-relevant action, target payload, and S2 criticality
 * from a ToolCall so the permission & Lokahi WASM gates evaluate the ACTUAL
 * command/path/URL/spend instead of only `cwd`.
 */
export function extractToolIntent(
  call: ToolCall,
  cwd: string,
): ExtractedToolIntent {
  const input = asRecord(call.input);
  const name = call.name;
  const normalizedName = name.toLowerCase();

  if (SHELL_TOOLS.has(normalizedName)) {
    const command = firstString(input, ["command", "cmd", "input"]) ?? "";
    const target =
      command || (Object.keys(input).length > 0 ? JSON.stringify(input) : cwd);
    const isDestructive = isDestructiveShellCommand(command);
    return {
      check: { tool: name, action: "exec", target },
      isS2Critical: isDestructive,
    };
  }

  if (READ_TOOLS.has(normalizedName)) {
    const target =
      firstString(input, ["path", "filePath", "file", "filename", "dir", "directory", "pattern", "query", "url", "target"]) ??
      cwd;
    return {
      check: { tool: name, action: "read", target },
      isS2Critical: false,
    };
  }

  if (WRITE_TOOLS.has(normalizedName)) {
    const target =
      firstString(input, ["path", "filePath", "file", "filename", "target_file", "target"]) ?? cwd;
    return {
      check: { tool: name, action: "write", target },
      isS2Critical: false,
    };
  }

  if (DELETE_TOOLS.has(normalizedName)) {
    const target =
      firstString(input, ["path", "file", "filePath", "filename", "target"]) ?? cwd;
    return {
      check: { tool: name, action: "delete", target },
      isS2Critical: false,
    };
  }

  if (normalizedName === "browser") {
    const target =
      firstString(input, ["url", "href", "endpoint", "selector", "action"]) ??
      JSON.stringify(input);
    return {
      check: { tool: name, action: "network", target },
      isS2Critical: false,
    };
  }

  if (normalizedName === "gpu_compute") {
    const actionName = firstString(input, ["action", "op"]) ?? "list";
    const jurisdiction = firstString(input, ["jurisdiction", "region"]);
    const estimatedSpendUsd =
      typeof input.estimatedSpendUsd === "number"
        ? input.estimatedSpendUsd
        : typeof input.hours === "number" && typeof input.costPerHr === "number"
          ? input.hours * input.costPerHr
          : undefined;
    const isProvision = actionName === "provision" || actionName === "launch";
    return {
      check: {
        tool: name,
        action: "network",
        target: JSON.stringify(input),
      },
      isS2Critical: isProvision,
      jurisdiction,
      estimatedSpendUsd,
    };
  }

  if (normalizedName === "git") {
    const args = Array.isArray(input.args)
      ? input.args.map(String).join(" ")
      : firstString(input, ["command", "subcommand", "args"]) ?? "";
    const target = `git ${args}`.trim();
    const isS2 = /(--force|\bpush\b.*\bmain\b|\breset\s+--hard\b)/i.test(target);
    return {
      check: { tool: name, action: "exec", target },
      isS2Critical: isS2,
    };
  }

  if (NETWORK_TOOLS.has(normalizedName)) {
    const target =
      firstString(input, ["url", "uri", "endpoint", "repo", "prompt", "target"]) ??
      JSON.stringify(input);
    return {
      check: { tool: name, action: "network", target },
      isS2Critical: false,
    };
  }

  if (SAVVY_READ_TOOLS.has(normalizedName)) {
    return {
      check: { tool: name, action: "read", target: cwd },
      isS2Critical: false,
    };
  }

  if (SAVVY_EXEC_TOOLS.has(normalizedName)) {
    const target =
      firstString(input, ["target", "workflow_id", "command"]) ??
      (Object.keys(input).length > 0 ? JSON.stringify(input) : cwd);
    return {
      check: { tool: name, action: "exec", target },
      isS2Critical: false,
    };
  }

  // MCP-bridged and plugin tools: classify from the tool name so read-only
  // tools can follow the read rules while write/exec/network tools stay under
  // the corresponding policy. Unknown names keep the conservative `exec`
  // fallback.
  const classified = classifyToolNameAction(name);
  if (classified !== "exec") {
    const target =
      firstString(
        input,
        classified === "read"
          ? ["path", "filePath", "file", "dir", "directory", "pattern", "query", "url", "target"]
          : ["command", "path", "filePath", "file", "url", "target"],
      ) ??
      (Object.keys(input).length > 0 ? JSON.stringify(input) : cwd);
    return {
      check: { tool: name, action: classified, target },
      isS2Critical: false,
    };
  }

  const fallbackTarget =
    firstString(input, ["command", "path", "filePath", "url", "target"]) ??
    (Object.keys(input).length > 0 ? JSON.stringify(input) : cwd);
  return {
    check: { tool: name, action: "exec", target: fallbackTarget },
    isS2Critical: false,
  };
}

export interface LokahiManifestPolicy {
  manifest_version?: string;
  expires?: string;
  signature?: string;
  residency?: string[];
  tools?: Record<
    string,
    {
      class?: "read" | "write" | "irreversible";
      args?: Record<string, string | null>;
      jurisdiction?: string;
    }
  >;
}

/**
 * Validate an optional Lokahi Boundary Manifest (RFC-8785 / v0.1.3+ rules 1-3 + default-deny tool policy).
 * Returns null if allowed, or a refusal reason string if denied.
 */
export function checkLokahiManifestToolPolicy(
  manifestPath: string,
  toolName: string,
  now: Date = new Date(),
  opts?: { publicKeyPath?: string; publicKeyPem?: string; toolInput?: unknown },
): string | null {
  if (!existsSync(manifestPath)) {
    return `lokahi_manifest_missing: ${manifestPath}`;
  }
  let manifest: LokahiManifestPolicy;
  try {
    manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as LokahiManifestPolicy;
  } catch {
    return "lokahi_manifest_malformed";
  }

  // Rule 1: signature non-empty
  if (!manifest.signature || typeof manifest.signature !== "string" || manifest.signature.trim() === "") {
    return "unsigned_manifest";
  }

  // Rule 1b: cryptographic RFC-8785 + Ed25519 verification when a trusted public key is configured
  let pubPem = opts?.publicKeyPem;
  if (!pubPem && opts?.publicKeyPath) {
    if (!existsSync(opts.publicKeyPath)) {
      return `lokahi_public_key_missing: ${opts.publicKeyPath}`;
    }
    try {
      pubPem = readFileSync(opts.publicKeyPath, "utf8");
    } catch {
      return "lokahi_public_key_unreadable";
    }
  }
  if (pubPem) {
    const verification = verifyManifestEd25519(
      manifest as unknown as Record<string, unknown>,
      pubPem,
    );
    if (!verification.valid) {
      return `invalid_manifest_signature:${verification.reason ?? "verification_failed"}`;
    }
  }

  // Rule 3: expires must be timezone-aware ISO string in the future
  if (!manifest.expires || typeof manifest.expires !== "string") {
    return "expired_manifest";
  }
  const hasTz = /(Z|[+-]\d{2}:\d{2})$/i.test(manifest.expires.trim());
  const expMs = Date.parse(manifest.expires);
  if (!hasTz || !Number.isFinite(expMs) || expMs <= now.getTime()) {
    return "expired_manifest";
  }

  // Rule 3a: default-deny tool policy
  if (!manifest.tools || typeof manifest.tools !== "object") {
    return "no_tool_policy";
  }
  if (!(toolName in manifest.tools)) {
    return `tool_not_in_manifest:${toolName}`;
  }

  // Rule 4: argument-level constraints when configured for the tool
  const toolEntry = manifest.tools[toolName];
  if (toolEntry?.args && opts?.toolInput !== undefined) {
    const argErr = evaluateToolArgConstraints(toolName, opts.toolInput, toolEntry.args);
    if (argErr) {
      return argErr;
    }
  }

  return null;
}

export interface RuntimePermissionEngineOptions {
  cwd: string;
  /** Additional workspace roots (`--add-dir`). */
  extraRoots?: string[];
  modules?: ModulesConfig;
  onAdvisory?: (message: string) => void;
  /** Injectable WASM loader for deterministic offline unit tests */
  wasmLoader?: LokahiWasmSyncExports | null | (() => LokahiWasmSyncExports | null);
  /** Execution mode; plan/verify/ask hard-deny mutating tool calls. */
  executionMode?: Mode;
  /** Extra programmatic rules merged into the loaded rule set. */
  rules?: unknown[];
  /** Pre-loaded canonical rule set (tests / controller). */
  loadedRules?: LoadedPermissionRules;
  /**
   * Optional canonical Guard decision log. When set, the async `enforce*`
   * methods append one decision record (and `guard.decision` receipt when the
   * log has a signer) per evaluation. `check` / `checkCall` never receipt.
   */
  guardLog?: GuardDecisionLog;
  /** Module name recorded on runtime decision receipts. Default "lokahi-runtime". */
  guardModule?: string;
  /** Explain level for receipted decisions. Default "fails". */
  guardExplain?: ExplainLevel;
  /** Extra masking keys applied to receipted decisions. */
  guardMaskKeys?: Array<string | RegExp>;
}

/** Context forwarded to the decision log by the async `enforce*` methods. */
export interface RuntimeEnforceOptions {
  sessionId?: string;
  callId?: string;
  latencyMs?: number;
  mode?: string;
  approvalMode?: string;
  resolution?: DecisionAuditResolution;
  /** Explain level override for this receipted decision. */
  explain?: ExplainLevel;
  /** Extra masked call material attached to a bare `enforceCheck` receipt. */
  inputs?: Record<string, unknown>;
}

export interface RuntimePermissionEngine extends PermissionEngine {
  /** Decision log this engine was created with, if any. */
  readonly guardLog?: GuardDecisionLog;
  checkCall(call: ToolCall): PermissionDecision;
  /**
   * Async receipting variant of `checkCall`: one evaluation, then (when the
   * engine was created with `guardLog`) exactly one canonical decision-log
   * record and `guard.decision` receipt. A log/signing failure fails closed:
   * allow/ask become deny (`guard.audit_unavailable`), deny stays deny.
   * Without a `guardLog` the decision is returned unchanged, `logged: false`.
   */
  enforceCall(
    call: ToolCall,
    opts?: RuntimeEnforceOptions,
  ): Promise<RuntimeDecisionEnforceResult>;
  /** Same receipting contract for a bare `PermissionCheck`. */
  enforceCheck(
    req: PermissionCheck,
    opts?: RuntimeEnforceOptions,
  ): Promise<RuntimeDecisionEnforceResult>;
}

/**
 * Create the runtime permission engine respecting `modules.lokahi.mode`:
 * - `off`: developer-friendly local permission checks without WASM blocking
 * - `advisory`: runs full Lokahi WASM + manifest checks, logs warnings, never blocks
 * - `enforce`: fail-closed Lokahi WASM + optional manifest + jurisdiction/budget checks
 */
export function createRuntimePermissionEngine(
  opts: RuntimePermissionEngineOptions,
): RuntimePermissionEngine {
  const modules = opts.modules ?? DEFAULT_MODULES_CONFIG;
  const lokahiMode = modules.lokahi.mode;
  const executionMode = opts.executionMode;
  const defaultEngine = new DefaultPermissionEngine(opts.cwd, opts.extraRoots);
  const loadedRules =
    opts.loadedRules ??
    loadPermissionRules({ cwd: opts.cwd, extraRules: opts.rules });
  const policyEngine = createPolicyEngine({
    cwd: opts.cwd,
    ...(opts.extraRoots !== undefined ? { extraRoots: opts.extraRoots } : {}),
    loadedRules,
  });

  const planDeny = (tool: string): PermissionDecision => ({
    allowed: false,
    requiresApproval: false,
    reason: `plan_mode: Mode is ${String(executionMode).toUpperCase()} — '${tool}' is a write tool and is blocked. Switch to ACT mode to execute (slash: /mode act).`,
    ruleIds: [`mode-${String(executionMode)}`],
  });

  const evaluateCheck = (
    req: PermissionCheck,
    extra?: {
      isS2Critical?: boolean;
      jurisdiction?: string;
      estimatedSpendUsd?: number;
      toolInput?: unknown;
      call?: ToolCall;
    },
  ): PermissionDecision => {
    // Read-only modes (plan / verify / ask) hard-deny mutating calls inside
    // the permission path so direct executor paths cannot bypass hooks.
    if (executionMode && isReadOnlyMode(executionMode)) {
      const mutating = extra?.call
        ? isMutatingToolCall(extra.call)
        : req.action === "write" ||
          req.action === "edit" ||
          req.action === "delete" ||
          req.action === "exec";
      if (mutating) return planDeny(req.tool);
    }
    // GPU market governance checks apply whenever GPU tool is called
    if (req.tool === "gpu_compute") {
      if (!modules.gpuMarket.enabled) {
        return {
          allowed: false,
          reason: "gpu_market_disabled: GPU Cloud Market is disabled in config",
          requiresApproval: false,
        };
      }
      if (
        extra?.jurisdiction &&
        modules.gpuMarket.allowedJurisdictions &&
        modules.gpuMarket.allowedJurisdictions.length > 0 &&
        !modules.gpuMarket.allowedJurisdictions
          .map((j) => j.toUpperCase())
          .includes(extra.jurisdiction.toUpperCase())
      ) {
        return {
          allowed: false,
          reason: `residency_violation: jurisdiction "${extra.jurisdiction}" is outside allowed [${modules.gpuMarket.allowedJurisdictions.join(", ")}]`,
          requiresApproval: false,
        };
      }
      if (
        extra?.estimatedSpendUsd !== undefined &&
        modules.gpuMarket.budgetUsd !== undefined &&
        modules.gpuMarket.budgetUsd > 0 &&
        extra.estimatedSpendUsd > modules.gpuMarket.budgetUsd
      ) {
        return {
          allowed: false,
          reason: `gpu_budget_exceeded: estimated $${extra.estimatedSpendUsd.toFixed(2)} exceeds cap $${modules.gpuMarket.budgetUsd.toFixed(2)}`,
          requiresApproval: false,
        };
      }
    }

    // Mode: OFF — zero Lokahi friction for solo developers
    if (lokahiMode === "off") {
      return defaultEngine.check(req);
    }

    // Mode: ADVISORY or ENFORCE — evaluate Lokahi manifest (if configured) + WASM gate + policy rules
    let denyReason: string | null = null;

    if (modules.lokahi.manifestPath) {
      const manifestErr = checkLokahiManifestToolPolicy(
        modules.lokahi.manifestPath,
        req.tool,
        new Date(),
        {
          ...(modules.lokahi.publicKeyPath
            ? { publicKeyPath: modules.lokahi.publicKeyPath }
            : {}),
          toolInput: extra?.toolInput,
        },
      );
      if (manifestErr) {
        denyReason = `lokahi-manifest: ${manifestErr}`;
      }
    }

    if (!denyReason) {
      const gate = evaluateLokahiGateSync(
        req.target,
        Boolean(extra?.isS2Critical),
        opts.wasmLoader,
      );
      if (!gate.allowed) {
        denyReason =
          gate.reason === "lokahi_gate_denied"
            ? "lokahi-gate-wasm: blocked by the WebAssembly safety gate"
            : `lokahi-gate-wasm: ${gate.reason}`;
      }
    }

    let policyRequiresApproval = false;
    if (!denyReason) {
      // Also run policy rules (e.g., write-outside-cwd)
      const polDecision =
        opts.wasmLoader === undefined
          ? policyEngine.evaluate(req)
          : defaultEngine.check(req);
      policyRequiresApproval = polDecision.requiresApproval;
      if (!polDecision.allowed) {
        denyReason = polDecision.reason;
      }
    }

    if (denyReason) {
      if (lokahiMode === "advisory") {
        opts.onAdvisory?.(
          `[lokahi:advisory] would deny ${req.tool} (${req.action}): ${denyReason}`,
        );
        return defaultEngine.check(req);
      }
      // Enforce mode: fail-closed
      return {
        allowed: false,
        reason: denyReason,
        requiresApproval: false,
      };
    }

    const decision = defaultEngine.check(req);
    return {
      ...decision,
      requiresApproval: decision.requiresApproval || policyRequiresApproval,
    };
  };

  const guardModule = opts.guardModule ?? RUNTIME_PERMISSION_MODULE;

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

  const guardCallForIntent = (
    call: ToolCall,
    intent: ExtractedToolIntent | undefined,
  ): GuardCall => {
    if (intent === undefined) {
      // The engine refused before extracting intent (Arniko guard): record
      // the tool and workspace without inspecting the payload.
      return {
        ...(call.id !== undefined ? { id: call.id } : {}),
        tool: call.name,
        action: "exec",
        target: opts.cwd,
        ...(call.input !== undefined ? { inputs: asRecord(call.input) } : {}),
      };
    }
    const metadata: Record<string, unknown> = {};
    if (intent.isS2Critical) metadata.critical = true;
    if (intent.jurisdiction !== undefined) metadata.jurisdiction = intent.jurisdiction;
    if (intent.estimatedSpendUsd !== undefined) {
      metadata.estimatedSpendUsd = intent.estimatedSpendUsd;
    }
    return {
      ...(call.id !== undefined ? { id: call.id } : {}),
      tool: intent.check.tool,
      action: intent.check.action,
      target: intent.check.target,
      ...(call.input !== undefined ? { inputs: asRecord(call.input) } : {}),
      ...(Object.keys(metadata).length > 0 ? { metadata } : {}),
    };
  };

  /** One evaluation plus the intent it evaluated, shared by check and enforce. */
  const evaluateCall = (
    call: ToolCall,
  ): { decision: PermissionDecision; intent: ExtractedToolIntent | undefined } => {
    const arnikoDecision = checkArnikoToolGuard(call, modules, opts.cwd);
    if (!arnikoDecision.allowed) {
      return { decision: arnikoDecision, intent: undefined };
    }
    const intent = extractToolIntent(call, opts.cwd);
    return {
      decision: evaluateCheck(
        { ...intent.check, critical: intent.isS2Critical },
        {
          isS2Critical: intent.isS2Critical,
          jurisdiction: intent.jurisdiction,
          estimatedSpendUsd: intent.estimatedSpendUsd,
          toolInput: call.input,
          call,
        },
      ),
      intent,
    };
  };

  return {
    ...(opts.guardLog !== undefined ? { guardLog: opts.guardLog } : {}),
    check(req: PermissionCheck): PermissionDecision {
      return evaluateCheck(req);
    },
    checkCall(call: ToolCall): PermissionDecision {
      return evaluateCall(call).decision;
    },
    async enforceCheck(req, enforceOpts) {
      return enforceDecision(
        evaluateCheck(req),
        {
          tool: req.tool,
          action: req.action,
          target: req.target,
          ...(enforceOpts?.inputs !== undefined
            ? { inputs: enforceOpts.inputs }
            : {}),
        },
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
