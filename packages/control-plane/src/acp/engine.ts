/**
 * The policy gate for ACP tool calls — the CLI's engine, not a copy of it.
 *
 * Two of the product's own modules are loaded from the installed CLI (the same
 * build `bin/dirgha.mjs` runs):
 *
 *  1. `createHeadlessPermissionEngine` — the deterministic refusals a headless
 *     run already gets: secret isolation, destructive shell, workspace
 *     confinement. Consulted only when it denies; its allow is not an allow.
 *  2. `createPolicyEngine` — the RFC-ordered rule engine, WASM capability gate
 *     first, then rules. The host supplies its own rule set and replaces the
 *     shipped generic `write-inside-cwd` ask with a workspace-scoped allow, so
 *     an agent working inside its own sandbox may read and write there, while
 *     deletion, shell execution and network access still fall through to the
 *     shipped `require_approval` rules. Builtin denies are never removable.
 *
 * The verdict is ALLOW, REFUSE or ESCALATE. There is no path here that turns an
 * unrecognised action into an allow: the engine's own default is deny.
 */

import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

export type AcpVerdictKind = "ALLOW" | "REFUSE" | "ESCALATE";

export interface AcpToolIntent {
  /** Canonical Dirgha tool name (`shell`, `fs_edit`, `fs_read`, …). */
  tool: string;
  input: Record<string, unknown>;
}

export interface AcpVerdict {
  verdict: AcpVerdictKind;
  ruleId: string;
  reason: string;
  tool: string;
  action: string;
  target: string;
  s2Critical: boolean;
}

export class AcpEngineUnavailable extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AcpEngineUnavailable";
  }
}

interface PolicyCheck {
  tool: string;
  action: "read" | "write" | "exec" | "delete" | "network";
  target: string;
  critical?: boolean;
}

interface PolicyDecision {
  allowed: boolean;
  reason: string;
  requiresApproval: boolean;
}

interface PolicyRule {
  id: string;
  reason: string;
  applies: { tools?: string[]; actions?: string[] };
  when?: { outsideCwd?: boolean; commandMatches?: string; startsWith?: string };
  effect: "allow" | "deny" | "require_approval";
}

interface PolicyModule {
  createPolicyEngine(opts: {
    cwd: string;
    rules?: PolicyRule[];
    omitBuiltinRuleIds?: string[];
  }): {
    evaluate(check: PolicyCheck): PolicyDecision;
  };
  DEFAULT_RULES: PolicyRule[];
}

interface HeadlessModule {
  createHeadlessPermissionEngine(
    cwd: string,
  ): { check(check: PolicyCheck): PolicyDecision };
}

interface RuntimeModule {
  extractToolIntent(
    call: { name: string; input: unknown },
    cwd: string,
  ): { check: PolicyCheck; isS2Critical: boolean };
}

interface CliEngineModules {
  policy: PolicyModule;
  headless: HeadlessModule;
  runtime: RuntimeModule;
}

/**
 * The host's own rules, evaluated before the shipped defaults.
 *
 * Inside the session's working directory an agent may read and write; that is
 * the sandbox it was given. Deletion, shell execution and network access are
 * deliberately absent here so the shipped rules decide them.
 */
export const ACP_HOST_RULES: PolicyRule[] = [
  {
    id: "acp.allow.workspace_read",
    applies: { actions: ["read"] },
    when: { outsideCwd: false },
    effect: "allow",
    reason: "host policy: reads inside the session sandbox are permitted",
  },
  {
    id: "acp.allow.workspace_write",
    applies: { actions: ["write"] },
    when: { outsideCwd: false },
    effect: "allow",
    reason: "host policy: writes inside the session sandbox are permitted",
  },
];

const HEADLESS_RULES: Array<{ match: RegExp; ruleId: string }> = [
  { match: /secret isolation/i, ruleId: "lokahi.secret_isolation" },
  { match: /destructive shell/i, ruleId: "lokahi.destructive_shell" },
  { match: /workspace confinement/i, ruleId: "lokahi.workspace_confinement" },
];

const moduleCache = new Map<string, Promise<CliEngineModules>>();

/** Where the installed CLI's built modules live for this deployment. */
export function resolveCliRoot(configured: string | null | undefined): string {
  if (configured && configured.trim()) return resolve(configured.trim());
  // packages/control-plane/src/acp -> repository root
  return resolve(join(import.meta.dirname, "..", "..", "..", ".."));
}

/**
 * Load `<cliRoot>/dist/safety/{policy,headless-policy,lokahi-runtime}.js`.
 * A missing build is a hard error, never a silent bypass: the caller refuses
 * the call and says why.
 */
export async function loadEngineModules(cliRoot: string): Promise<CliEngineModules> {
  const cached = moduleCache.get(cliRoot);
  if (cached) return cached;
  const load = (async (): Promise<CliEngineModules> => {
    const files = {
      policy: join(cliRoot, "dist", "safety", "policy.js"),
      headless: join(cliRoot, "dist", "safety", "headless-policy.js"),
      runtime: join(cliRoot, "dist", "safety", "lokahi-runtime.js"),
    };
    for (const [name, file] of Object.entries(files)) {
      if (!existsSync(file)) {
        throw new AcpEngineUnavailable(
          `the CLI build is missing ${name} at ${file}; build the CLI (npm run build) or set DIRGHA_CLI_ROOT`,
        );
      }
    }
    const [policy, headless, runtime] = await Promise.all([
      import(pathToFileURL(files.policy).href) as Promise<PolicyModule>,
      import(pathToFileURL(files.headless).href) as Promise<HeadlessModule>,
      import(pathToFileURL(files.runtime).href) as Promise<RuntimeModule>,
    ]);
    if (typeof policy.createPolicyEngine !== "function" || typeof headless.createHeadlessPermissionEngine !== "function") {
      throw new AcpEngineUnavailable("the CLI build does not export the permission engines it used to");
    }
    return { policy, headless, runtime };
  })();
  moduleCache.set(cliRoot, load);
  load.catch(() => moduleCache.delete(cliRoot));
  return load;
}

function headlessRuleId(reason: string): string {
  for (const entry of HEADLESS_RULES) {
    if (entry.match.test(reason)) return entry.ruleId;
  }
  return "lokahi.headless_refusal";
}

/** The engine prefixes a decision's reason with the rule id it matched. */
/** The engine prefixes a decision's reason with the rule id it matched. */
function ruleIdFor(reason: string, rules: PolicyRule[], fallback: string): string {
  const found = rules.find(
    (rule) => reason === rule.reason || reason.startsWith(`${rule.id}:`),
  );
  return found?.id ?? fallback;
}

export class AcpPolicyEngine {
  private readonly cwdEngines = new Map<
    string,
    { headless: HeadlessModule["createHeadlessPermissionEngine"] extends never ? never : ReturnType<HeadlessModule["createHeadlessPermissionEngine"]>; policy: ReturnType<PolicyModule["createPolicyEngine"]> }
  >();

  private readonly modules: CliEngineModules;

  constructor(modules: CliEngineModules) {
    this.modules = modules;
  }

  static async load(cliRoot: string): Promise<AcpPolicyEngine> {
    return new AcpPolicyEngine(await loadEngineModules(cliRoot));
  }

  private forCwd(cwd: string) {
    const cached = this.cwdEngines.get(cwd);
    if (cached) return cached;
    const built = {
      headless: this.modules.headless.createHeadlessPermissionEngine(cwd),
      policy: this.modules.policy.createPolicyEngine({
        cwd,
        rules: ACP_HOST_RULES,
        // The host's workspace-write allow replaces the shipped generic ask;
        // outside-cwd writes, deletes, exec and network still hit builtin rules.
        omitBuiltinRuleIds: ["write-inside-cwd"],
      }),
    };
    this.cwdEngines.set(cwd, built);
    return built;
  }

  /**
   * Evaluate one agent tool call. `intent` is canonicalised through the CLI's
   * own `extractToolIntent`, so a shell command, a path and a URL are judged
   * the way the gateway judges them.
   */
  evaluate(intent: AcpToolIntent, cwd: string, isS2CriticalOverride?: boolean): AcpVerdict {
    const engines = this.forCwd(cwd);
    const extracted = this.modules.runtime.extractToolIntent(
      { name: intent.tool, input: intent.input },
      cwd,
    );
    const check: PolicyCheck = {
      ...extracted.check,
      critical: isS2CriticalOverride ?? extracted.isS2Critical,
    };

    // 1. The deterministic refusals. An allow here is not decisive.
    const headless = engines.headless.check(check);
    if (!headless.allowed) {
      return {
        verdict: "REFUSE",
        ruleId: headlessRuleId(headless.reason),
        reason: headless.reason,
        tool: intent.tool,
        action: check.action,
        target: check.target,
        s2Critical: Boolean(check.critical),
      };
    }

    // 2. The Lokahi engine: WASM capability gate, host rules, shipped rules.
    const decision = engines.policy.evaluate(check);
    if (!decision.allowed) {
      return {
        verdict: "REFUSE",
        ruleId: ruleIdFor(decision.reason, [...ACP_HOST_RULES, ...this.modules.policy.DEFAULT_RULES], "lokahi.default_deny"),
        reason: decision.reason,
        tool: intent.tool,
        action: check.action,
        target: check.target,
        s2Critical: Boolean(check.critical),
      };
    }
    if (decision.requiresApproval) {
      return {
        verdict: "ESCALATE",
        ruleId: ruleIdFor(decision.reason, [...ACP_HOST_RULES, ...this.modules.policy.DEFAULT_RULES], "lokahi.require_approval"),
        reason: decision.reason,
        tool: intent.tool,
        action: check.action,
        target: check.target,
        s2Critical: Boolean(check.critical),
      };
    }
    return {
      verdict: "ALLOW",
      ruleId: ruleIdFor(decision.reason, ACP_HOST_RULES, "acp.allow"),
      reason: decision.reason,
      tool: intent.tool,
      action: check.action,
      target: check.target,
      s2Critical: Boolean(check.critical),
    };
  }
}

/** ACP's tool kinds and titles, canonicalised to Dirgha's tool names. */
export function canonicalToolName(toolCall: {
  toolCallId?: string;
  kind?: unknown;
  title?: string;
  rawInput?: unknown;
}): AcpToolIntent {
  const raw = (toolCall.rawInput ?? {}) as Record<string, unknown>;
  const kind = typeof toolCall.kind === "string" ? toolCall.kind : "other";
  const title = typeof toolCall.title === "string" ? toolCall.title : "";
  if (kind === "execute") return { tool: "shell", input: raw };
  if (kind === "edit" || kind === "delete") return { tool: "fs_edit", input: raw };
  if (kind === "read") return { tool: "fs_read", input: raw };
  if (kind === "search") return { tool: "search_grep", input: raw };
  if (kind === "fetch") return { tool: "browser", input: raw };
  // A titled tool call that names a known tool is honoured; anything else is
  // judged as an exec of its own title, which the shipped rules escalate.
  if (/\bshell\b|\bcommand\b|\bterminal\b/i.test(title)) return { tool: "shell", input: raw };
  return { tool: title || "acp.tool", input: raw };
}
