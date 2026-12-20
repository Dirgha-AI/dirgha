/**
 * Policy engine. Evaluates a PermissionCheck against an ordered rule
 * list and returns a decision (allow / deny / require_approval). The
 * default ruleset ships in-code; user and project rules are merged at
 * config load time.
 */

import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import type {
  PermissionCheck,
  PermissionDecision,
} from "../tools/permission.js";
import { canonicalizePath } from "../utils/fs.js";
import {
  BUILTIN_PERMISSION_RULES,
  DEFAULT_DENY_REASON,
  evaluatePermissionRules,
  isAuditCredentialTarget,
  normalizePermissionRule,
  type PermissionAction,
  type PermissionConditions,
  type LoadedPermissionRules,
  type PermissionRule,
  type RuleLoadError,
  type RuleSource,
} from "./permission-rules.js";

// Minimal WebAssembly types. tsconfig uses lib es2022 without DOM, so the
// global WebAssembly namespace is not typed; Node provides it at runtime.
interface LokahiWasmMemory { buffer: ArrayBuffer; grow(delta: number): number }
interface LokahiWasmApi {
  Module: new (bytes: ArrayBufferView | ArrayBuffer) => object;
  Instance: new (mod: object, imports: Record<string, Record<string, unknown>>) => { exports: Record<string, unknown> };
}
const WasmApi = (globalThis as unknown as { WebAssembly: LokahiWasmApi }).WebAssembly;

export interface LokahiWasmSyncExports {
  memory: LokahiWasmMemory;
  lokahi_c_abi_evaluate_utf8: (ptr: number, len: number, isS2Critical: number) => number;
  lokahi_alloc?: (size: number) => number;
  lokahi_free?: (ptr: number, size: number) => void;
  alloc?: (size: number) => number;
  malloc?: (size: number) => number;
}

export interface LokahiGateResult {
  allowed: boolean;
  reason: string;
}

let cachedLokahiSync: LokahiWasmSyncExports | null | undefined;

function getLokahiWasmSync(): LokahiWasmSyncExports | null {
  if (cachedLokahiSync !== undefined) return cachedLokahiSync;
  try {
    const here = dirname(fileURLToPath(import.meta.url));
    const rootDir = resolve(here, "..", "..");
    const wasmPath = join(rootDir, "extensions", "firefox-mv3", "lokahi_gate.wasm");
    if (!existsSync(wasmPath)) {
      cachedLokahiSync = null;
      return null;
    }
    const bytes = readFileSync(wasmPath);
    const mod = new WasmApi.Module(bytes);
    const inst = new WasmApi.Instance(mod, {});
    cachedLokahiSync = inst.exports as unknown as LokahiWasmSyncExports;
    return cachedLokahiSync;
  } catch {
    cachedLokahiSync = null;
    return null;
  }
}

/** Evaluate the WASM gate and fail closed for missing, malformed, throwing, or unknown verdicts. */
export function evaluateLokahiGateSync(
  payload: string,
  isS2Critical: boolean,
  wasmOrLoader?: LokahiWasmSyncExports | null | (() => LokahiWasmSyncExports | null),
): LokahiGateResult {
  try {
    const wasm = typeof wasmOrLoader === "function"
      ? wasmOrLoader()
      : wasmOrLoader === undefined ? getLokahiWasmSync() : wasmOrLoader;
    if (!wasm || typeof wasm.lokahi_c_abi_evaluate_utf8 !== "function" || !wasm.memory) {
      return { allowed: false, reason: "lokahi_gate_unavailable" };
    }
    const encoded = new TextEncoder().encode(payload);
    const allocator = wasm.lokahi_alloc ?? wasm.alloc ?? wasm.malloc;
    if (typeof allocator !== "function") {
      return { allowed: false, reason: "lokahi_gate_allocator_unavailable" };
    }
    const pointer = allocator(encoded.length);
    if (!Number.isInteger(pointer) || pointer < 0 || pointer + encoded.length > wasm.memory.buffer.byteLength) {
      return { allowed: false, reason: "lokahi_gate_memory_unavailable" };
    }
    try {
      new Uint8Array(wasm.memory.buffer, pointer, encoded.length).set(encoded);
      const verdict = wasm.lokahi_c_abi_evaluate_utf8(pointer, encoded.length, isS2Critical ? 1 : 0);
      if (verdict === 1) return { allowed: true, reason: "lokahi_gate_allow" };
      if (verdict === 0) return { allowed: false, reason: "lokahi_gate_denied" };
      return { allowed: false, reason: "lokahi_gate_unavailable" };
    } finally {
      if (typeof wasm.lokahi_free === "function") {
        try {
          wasm.lokahi_free(pointer, encoded.length);
        } catch {
          // ignore free errors
        }
      }
    }
  } catch {
    return { allowed: false, reason: "lokahi_gate_unavailable" };
  }
}

export interface PolicyRule {
  id: string;
  applies: { tools?: string[]; actions?: PermissionCheck["action"][] };
  when?: PolicyCondition;
  effect: "allow" | "deny" | "require_approval";
  reason: string;
}

export interface PolicyCondition {
  pathMatches?: string; // glob relative to cwd
  commandMatches?: string; // regex against target
  outsideCwd?: boolean;
  startsWith?: string;
}

export interface PolicyEngineOptions {
  cwd: string;
  rules?: PolicyRule[];
  /** Canonical loaded rule set (builtins + user/project/session). */
  loadedRules?: LoadedPermissionRules;
}

export interface PolicyEngine {
  evaluate(req: PermissionCheck): PermissionDecision;
}

export const DEFAULT_RULES: PolicyRule[] = [
  {
    id: "read-inside-cwd",
    applies: { actions: ["read"] },
    when: { outsideCwd: false },
    effect: "allow",
    reason:
      "reads inside the working directory are permitted without prompting",
  },
  {
    id: "read-outside-cwd",
    applies: { actions: ["read"] },
    when: { outsideCwd: true },
    effect: "require_approval",
    reason: "reading outside the working directory requires approval",
  },
  {
    id: "write-inside-cwd",
    applies: { actions: ["write"] },
    when: { outsideCwd: false },
    effect: "require_approval",
    reason: "writes inside the working directory require approval",
  },
  {
    id: "write-outside-cwd",
    applies: { actions: ["write"] },
    when: { outsideCwd: true },
    effect: "deny",
    reason: "writes outside the working directory are forbidden by default",
  },
  {
    id: "delete",
    applies: { actions: ["delete"] },
    effect: "require_approval",
    reason: "deletions require approval",
  },
  {
    id: "exec-danger-force",
    applies: { actions: ["exec"] },
    when: {
      commandMatches:
        "(?:rm -rf|git push --force|git reset --hard|DROP TABLE|kubectl delete)",
    },
    effect: "require_approval",
    reason: "potentially destructive command requires explicit approval",
  },
  {
    id: "exec-default",
    applies: { actions: ["exec"] },
    effect: "require_approval",
    reason: "shell execution requires approval",
  },
  {
    id: "network-default",
    applies: { actions: ["network"] },
    effect: "require_approval",
    reason: "network access requires approval",
  },
];

function adaptPolicyRule(
  rule: PolicyRule,
  index: number,
  source: RuleSource,
  origin: string,
): PermissionRule[] {
  const actions: PermissionAction[] =
    rule.applies.actions && rule.applies.actions.length > 0
      ? (rule.applies.actions as PermissionAction[])
      : ["*"];
  const conditions: PermissionConditions = {};
  if (rule.when?.outsideCwd !== undefined) {
    conditions.outsideCwd = rule.when.outsideCwd;
  }
  if (rule.when?.commandMatches !== undefined) {
    conditions.commandMatches = rule.when.commandMatches;
  }
  if (rule.when?.startsWith !== undefined) {
    conditions.startsWith = rule.when.startsWith;
  }
  let resource = "**";
  if (rule.when?.pathMatches !== undefined) resource = rule.when.pathMatches;
  else if (rule.when?.outsideCwd === true) resource = "../**";
  const effect = rule.effect === "require_approval" ? "ask" : rule.effect;
  return actions.map((action) =>
    normalizePermissionRule(
      {
        id: rule.id,
        action,
        resource,
        effect,
        reason: rule.reason,
        ...(rule.applies.tools ? { tools: rule.applies.tools } : {}),
        ...(Object.keys(conditions).length > 0 ? { conditions } : {}),
      },
      source,
      origin,
    ),
  );
}

export function createPolicyEngine(opts: PolicyEngineOptions): PolicyEngine {
  const cwd = canonicalizePath(resolve(opts.cwd));
  const rules: PermissionRule[] = [];
  const errors: RuleLoadError[] = [];
  if (opts.loadedRules) {
    rules.push(...opts.loadedRules.rules);
    errors.push(...opts.loadedRules.errors);
  } else {
    for (let i = 0; i < (opts.rules ?? []).length; i++) {
      const rule = opts.rules![i]!;
      try {
        rules.push(...adaptPolicyRule(rule, i, "user", "policy-options"));
      } catch (err) {
        errors.push({
          source: "user",
          origin: "policy-options",
          message: `rule[${i}] (${rule.id ?? "?"}): ${err instanceof Error ? err.message : String(err)}`,
        });
      }
    }
    for (const builtin of BUILTIN_PERMISSION_RULES) {
      rules.push({ ...builtin });
    }
  }

  const evaluate = (req: PermissionCheck): PermissionDecision => {
    if (isAuditCredentialTarget(req, cwd)) {
      return {
        allowed: false,
        requiresApproval: false,
        reason:
          "audit-credential-protected: Gateway signing keys are inaccessible to tool calls",
      };
    }
    // The WASM capability firewall is mandatory unless the explicit local-development opt-out is set.
    // Keep the S2-critical flag in step with the interceptor: destructive edits
    // and shell execution both get the stricter gate, not deletion alone.
    const isS2Critical =
      req.critical ?? (req.action === "delete" || req.action === "exec");
    const gate = evaluateLokahiGateSync(req.target, isS2Critical);
    if (!gate.allowed && gate.reason !== "lokahi_gate_denied") {
      return { allowed: false, reason: gate.reason, requiresApproval: false };
    }
    if (!gate.allowed) {
      return {
        allowed: false,
        reason: "lokahi-gate-wasm: blocked by the WebAssembly safety gate",
        requiresApproval: false,
      };
    }
    const decision = evaluatePermissionRules(rules, req, { cwd, errors });
    if (decision.reason === DEFAULT_DENY_REASON) {
      return {
        allowed: false,
        requiresApproval: false,
        reason: DEFAULT_DENY_REASON,
      };
    }
    return {
      allowed: decision.allowed,
      requiresApproval: decision.requiresApproval,
      reason: decision.reason,
      ...(decision.ruleIds.length > 0 ? { ruleIds: decision.ruleIds } : {}),
    };
  };

  return { evaluate };
}
