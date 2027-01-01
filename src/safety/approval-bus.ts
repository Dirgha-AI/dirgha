/**
 * Approval bus. Pluggable subscribers receive ApprovalRequests; the
 * first subscriber whose response is non-undefined wins. When no
 * subscriber responds, the bus defaults to deny (safe default).
 *
 * Session semantics:
 *   - `approve_once` grants exactly one call and is never cached.
 *   - `approve_session` adds the tool to the in-memory session allow set.
 *   - `deny_once` denies one call only.
 *   - `deny_always` adds the tool to the session deny set; deny wins over
 *     any later session allow.
 *   - timeout / thrown subscriber / unrecognised response resolves deny.
 *
 * Durable allow-always rules live in a private JSON file (mode 0600):
 * project scope by default at `<cwd>/.dirgha/approval-rules.json`, or user
 * scope at `~/.dirgha/approval-rules.json`. Every grant records its scope
 * and expiry and appends one audit line to the matching `.audit.jsonl`
 * file. Unreadable, malformed or invalid rule files fail closed: no rule
 * in them is ever treated as an allow.
 */

import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { ApprovalBus, ApprovalDecision } from "../kernel/types.js";
import {
  evaluatePermissionRules,
  isPermissionRuleExpired,
  validatePermissionRule,
  type PermissionRule,
} from "./permission-rules.js";

export interface ApprovalRequest {
  id: string;
  tool: string;
  summary: string;
  diff?: string;
  reason?: string;
}

export type ApprovalResponse = ApprovalDecision;

export type ApprovalSubscriber = (req: ApprovalRequest) => Promise<ApprovalResponse | undefined>;

export interface ConfigurableApprovalBus extends ApprovalBus {
  subscribe(subscriber: ApprovalSubscriber): () => void;
  setRequiresApprovalPredicate(fn: (toolName: string, input: unknown) => boolean): void;
  allowToolAlways(toolName: string): void;
  denyToolAlways(toolName: string): void;
}

export type ApprovalRuleScope = "project" | "user";

export const DEFAULT_APPROVAL_RULE_TTL_MS = 24 * 60 * 60 * 1000;

export interface DurableApprovalStoreOptions {
  /** Project cwd for the default project-scoped store. */
  cwd?: string;
  homeDir?: string;
  scope?: ApprovalRuleScope;
  /** Override the rule file path. */
  file?: string;
  /** Lifetime of a saved allow-always rule (default 24 h). */
  ttlMs?: number;
  now?: () => number;
}

export interface DurableApprovalStore {
  readonly file: string;
  readonly auditFile: string;
  readonly scope: ApprovalRuleScope;
  readonly loadError?: string;
  rules(): PermissionRule[];
  allows(tool: string): boolean;
  saveAllow(tool: string, reason?: string): PermissionRule | undefined;
}

const VALID_RESPONSES = new Set<string>([
  'approve',
  'deny',
  'approve_once',
  'approve_session',
  'deny_once',
  'deny_always',
]);

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

export function durableApprovalRulesFile(options: DurableApprovalStoreOptions = {}): string {
  if (options.file) return options.file;
  const scope = options.scope ?? "project";
  const base = scope === "user" ? (options.homeDir ?? homedir()) : (options.cwd ?? process.cwd());
  return join(base, ".dirgha", "approval-rules.json");
}

function auditFileFor(file: string): string {
  return file.endsWith(".json") ? `${file.slice(0, -5)}.audit.jsonl` : `${file}.audit.jsonl`;
}

function parseApprovalRulesFile(
  file: string,
  scope: ApprovalRuleScope,
): { rules: PermissionRule[]; error?: string } {
  if (!existsSync(file)) return { rules: [] };
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (err) {
    return { rules: [], error: `unreadable approval rules file: ${err instanceof Error ? err.message : String(err)}` };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    return { rules: [], error: `malformed approval rules JSON: ${err instanceof Error ? err.message : String(err)}` };
  }
  let rawRules: unknown[];
  if (Array.isArray(parsed)) rawRules = parsed;
  else if (isRecord(parsed) && Array.isArray(parsed.rules)) rawRules = parsed.rules;
  else return { rules: [], error: "approval rules file must be an array or an object with a rules array" };

  const rules: PermissionRule[] = [];
  for (let i = 0; i < rawRules.length; i++) {
    const raw = rawRules[i];
    if (isRecord(raw) && raw.effect !== "allow") {
      return { rules: [], error: `rule[${i}]: approval rules must have effect allow` };
    }
    const validated = validatePermissionRule(raw, scope, file);
    if (!validated.ok) return { rules: [], error: `rule[${i}]: ${validated.error}` };
    if (!validated.rule.expiresAt) {
      return { rules: [], error: `rule[${i}]: approval rule needs expiresAt` };
    }
    rules.push(validated.rule);
  }
  return { rules };
}

export function createDurableApprovalStore(
  options: DurableApprovalStoreOptions = {},
): DurableApprovalStore {
  const scope = options.scope ?? "project";
  const cwd = options.cwd ?? process.cwd();
  const file = durableApprovalRulesFile({
    ...options,
    scope,
    cwd,
    homeDir: options.homeDir ?? homedir(),
  });
  const auditFile = auditFileFor(file);
  const now = options.now ?? (() => Date.now());
  const ttlMs = options.ttlMs ?? DEFAULT_APPROVAL_RULE_TTL_MS;
  let state = parseApprovalRulesFile(file, scope);

  const activeRules = (): PermissionRule[] =>
    state.rules.filter((rule) => !isPermissionRuleExpired(rule, now()));

  return {
    file,
    auditFile,
    scope,
    get loadError() {
      return state.error;
    },
    rules: activeRules,
    allows(tool: string): boolean {
      if (state.error) return false;
      const rules = activeRules();
      if (rules.length === 0) return false;
      return evaluatePermissionRules(rules, { tool, action: "read", target: "" }, { cwd, nowMs: now() }).allowed;
    },
    saveAllow(tool: string, reason?: string): PermissionRule | undefined {
      if (state.error) return undefined;
      const current = parseApprovalRulesFile(file, scope);
      if (current.error) {
        state = current;
        return undefined;
      }
      const nowMs = now();
      const validated = validatePermissionRule(
        {
          id: `approval-${randomUUID()}`,
          action: "*",
          resource: tool,
          effect: "allow",
          reason: reason ?? `allow ${tool} always from the TUI approval prompt`,
          source: scope,
          expiresAt: new Date(nowMs + ttlMs).toISOString(),
        },
        scope,
        file,
      );
      if (!validated.ok) return undefined;
      const rule = validated.rule;
      const nextRules = [...current.rules, rule];
      let tmp: string | undefined;
      try {
        mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
        tmp = `${file}.${process.pid}.${randomUUID()}.tmp`;
        writeFileSync(
          tmp,
          `${JSON.stringify({ version: 1, rules: nextRules }, null, 2)}\n`,
          { encoding: "utf8", mode: 0o600 },
        );
        chmodSync(tmp, 0o600);
        renameSync(tmp, file);
        chmodSync(file, 0o600);
        appendFileSync(
          auditFile,
          `${JSON.stringify({
            at: new Date(nowMs).toISOString(),
            event: "grant",
            id: rule.id,
            tool,
            scope,
            expiresAt: rule.expiresAt,
            reason: rule.reason,
          })}\n`,
          { encoding: "utf8", mode: 0o600 },
        );
        chmodSync(auditFile, 0o600);
      } catch {
        return undefined;
      }
      state = { rules: nextRules };
      return rule;
    },
  };
}

export interface CreateApprovalBusOptions {
  alwaysApprove?: string[];
  requestTimeoutMs?: number;
  durableApprovals?: DurableApprovalStore;
}

export function createApprovalBus(options: CreateApprovalBusOptions = {}): ConfigurableApprovalBus {
  const { alwaysApprove = [], requestTimeoutMs = 60000, durableApprovals } = options;
  const subscribers = new Set<ApprovalSubscriber>();
  const approve = new Set(alwaysApprove);
  const deny = new Set<string>();
  let requiresApproval = (toolName: string, _input: unknown): boolean => !approve.has(toolName) && !deny.has(toolName);

  const bus: ConfigurableApprovalBus = {
    requiresApproval(toolName, _input): boolean {
      // Deny always wins over any session allow or predicate.
      if (deny.has(toolName)) return true;
      if (approve.has(toolName)) return false;
      if (durableApprovals?.allows(toolName)) return false;
      return requiresApproval(toolName, _input);
    },
    canPrompt() {
      return subscribers.size > 0;
    },
    async request(req) {
      if (deny.has(req.tool)) return 'deny_always';
      if (approve.has(req.tool) || durableApprovals?.allows(req.tool)) return 'approve';

      let timer: ReturnType<typeof setTimeout> | undefined;
      const timeout = new Promise<ApprovalResponse>((resolve) => {
        timer = setTimeout(() => resolve('deny'), requestTimeoutMs);
      });

      const subscriberLoop = async (): Promise<ApprovalResponse> => {
        for (const sub of subscribers) {
          let response: ApprovalResponse | undefined;
          try {
            response = await sub(req);
          } catch {
            return 'deny';
          }
          if (response === undefined) continue;
          if (!VALID_RESPONSES.has(response)) return 'deny';
          if (response === 'deny_always') deny.add(req.tool);
          // approve_once / approve / deny / deny_once are one-shot only.
          if (response === 'approve_session') {
            if (!deny.has(req.tool)) approve.add(req.tool);
          }
          return response;
        }
        return 'deny';
      };

      try {
        return await Promise.race([subscriberLoop(), timeout]);
      } finally {
        if (timer !== undefined) clearTimeout(timer);
      }
    },
    subscribe(subscriber) {
      subscribers.add(subscriber);
      return () => { subscribers.delete(subscriber); };
    },
    setRequiresApprovalPredicate(fn) { requiresApproval = fn; },
    // Deny wins over any later session allow: allowToolAlways never
    // clears a session deny.
    allowToolAlways(toolName) { approve.add(toolName); },
    denyToolAlways(toolName) { deny.add(toolName); approve.delete(toolName); },
  };

  return bus;
}
