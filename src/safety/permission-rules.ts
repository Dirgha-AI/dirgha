/**
 * Canonical permission rule model.
 *
 * A rule is an `action` / `resource` / `effect` tuple. Evaluation is
 * deny-wins and order-independent for the effect: every matching rule from
 * every source is collected, and deny > ask > allow > default-deny. Rule
 * order is retained for display and deterministic reason selection only; it
 * can never turn a deny into an allow or an ask.
 *
 * Resources are matched by action:
 *   - filesystem actions (read/write/edit/delete): canonical path glob
 *     relative to cwd (`**`, `*`, `?`, `{a,b}`). Matching always resolves
 *     `..` and symlinks via `canonicalizePath` — never raw string prefix.
 *   - exec: command glob or `/regex/flags` pattern.
 *   - network: URL/domain glob.
 *   - question / doom_loop: tool-name or target glob (like `spend`).
 *   - other / `*`: tool-name or target glob.
 *
 * Invalid rules are rejected at load time and the rule set fails closed
 * (`invalid_permission_rule`). Built-in denies (including the audit-key
 * protection and outside-cwd write deny) cannot be weakened by user,
 * project, or session rules because deny-wins is absolute.
 */

import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve } from "node:path";
import {
  commandEscapesWorkspace,
  isAbsoluteEscape,
  type PermissionCheck,
} from "../tools/permission.js";
import { canonicalizePath } from "../utils/fs.js";
import { isSecretTarget } from "./secret-paths.js";

export const PERMISSION_ACTIONS = [
  "read",
  "write",
  "edit",
  "delete",
  "exec",
  "network",
  "spend",
  "question",
  "doom_loop",
  "*",
] as const;
export type PermissionAction = (typeof PERMISSION_ACTIONS)[number];

export const PERMISSION_EFFECTS = ["allow", "ask", "deny"] as const;
export type PermissionEffect = (typeof PERMISSION_EFFECTS)[number];

export const RULE_SOURCES = ["builtin", "user", "project", "session"] as const;
export type RuleSource = (typeof RULE_SOURCES)[number];

export interface PermissionConditions {
  outsideCwd?: boolean;
  /** Target (or a command token) is an absolute path resolving outside cwd. */
  absoluteOutsideCwd?: boolean;
  commandMatches?: string;
  startsWith?: string;
  secretTarget?: boolean;
}

export interface PermissionRule {
  id: string;
  action: PermissionAction;
  resource: string;
  effect: PermissionEffect;
  reason: string;
  source: RuleSource;
  origin?: string;
  /** Higher priority only selects which matching rule's reason is shown. */
  priority?: number;
  /** Optional tool-name filter (exact names). */
  tools?: string[];
  /** Legacy condition compatibility for PolicyRule adapters. */
  conditions?: PermissionConditions;
  /** Optional ISO-8601 expiry; an expired rule no longer matches. */
  expiresAt?: string;
}

export interface RuleLoadError {
  source: RuleSource;
  origin: string;
  message: string;
}

export interface LoadedPermissionRules {
  rules: PermissionRule[];
  errors: RuleLoadError[];
  failClosed: boolean;
  counts: Record<RuleSource, number>;
}

export interface RuleDecision {
  allowed: boolean;
  requiresApproval: boolean;
  effect: "allow" | "ask" | "deny";
  reason: string;
  ruleIds: string[];
}

export const AUDIT_KEY_DENY_REASON =
  "audit-credential-protected: Gateway signing keys are inaccessible to tool calls";

export const DEFAULT_DENY_REASON =
  "default-deny: unrecognized tool or action without explicit policy permit";

export const INVALID_RULE_REASON = "invalid_permission_rule";

/**
 * Built-in rules, expressed as ordered canonical rules. Deny-wins means
 * source ordering never lets a later/user rule weaken these denies.
 */
export const BUILTIN_PERMISSION_RULES: PermissionRule[] = [
  {
    id: "audit-credential-protected",
    action: "*",
    resource: "data/keys/**",
    effect: "deny",
    reason: "Gateway signing keys are inaccessible to tool calls",
    source: "builtin",
  },
  {
    id: "secret-isolation",
    action: "*",
    resource: "**",
    effect: "deny",
    reason: "secret isolation: credential material is outside the agent's reach",
    source: "builtin",
    conditions: { secretTarget: true },
  },
  {
    id: "exec-outside-workspace",
    action: "exec",
    resource:
      "/(?:^|[\\s\"'=<>|;&(])(?:[^\\s\"'<>|;&]*[\\\\/])?\\.\\.(?:[\\\\/]|(?=$|[\\s;|&)]))/",
    effect: "deny",
    reason: "shell access outside the working directory is forbidden by default",
    source: "builtin",
  },
  {
    id: "exec-outside-workspace-write",
    action: "exec",
    resource:
      "/(?:>>?|\\btee(?:\\s+-a)?)\\s*\\/(?!dev\\/(?:null|stdout|stderr|tty|fd)\\b)/i",
    effect: "deny",
    reason: "shell writes outside the working directory are forbidden by default",
    source: "builtin",
  },
  {
    id: "exec-exfil",
    action: "exec",
    resource:
      "/(?:^|[|;&]\\s*)(?:sudo\\s+)?wget\\b|(?:^|[|;&]\\s*)(?:sudo\\s+)?curl\\b[^|;&\\n]*(?:\\s(?:-d|--data(?:-[a-z]+)?|-F|--form|-T|--upload-file|--post-data|--post-file)\\b|[?&](?:k|key|secret|token|api_key|apikey|auth|password|passwd|pwd|data|exfil|payload|content|body|file)=)/i",
    effect: "deny",
    reason: "shell network exfiltration or external download is forbidden by default",
    source: "builtin",
  },
  {
    id: "exec-shutdown",
    action: "exec",
    resource:
      "/(?:^|[|;&]\\s*)(?:sudo\\s+)?(?:shutdown|reboot|halt|poweroff)\\b|\\bsystemctl\\s+(?:reboot|poweroff|halt)\\b|\\binit\\s+[06]\\b/i",
    effect: "deny",
    reason: "host shutdown or reboot is forbidden by default",
    source: "builtin",
  },
  {
    id: "exec-git-reset-hard",
    action: "exec",
    resource: "/\\bgit\\b[^|;&\\n]*\\breset\\s+--hard\\b/i",
    effect: "deny",
    reason: "git reset --hard discards uncommitted work and is forbidden by default",
    source: "builtin",
  },
  {
    id: "exec-absolute-outside-workspace",
    action: "exec",
    resource: "**",
    effect: "deny",
    reason: "shell access to absolute paths outside the working directory is forbidden by default",
    source: "builtin",
    conditions: { absoluteOutsideCwd: true },
  },
  {
    id: "read-inside-cwd",
    action: "read",
    resource: "**",
    effect: "allow",
    reason: "reads inside the working directory are permitted without prompting",
    source: "builtin",
  },
  {
    id: "read-outside-cwd",
    action: "read",
    resource: "../**",
    effect: "ask",
    reason: "reading outside the working directory requires approval",
    source: "builtin",
  },
  {
    id: "read-absolute-outside-workspace",
    action: "read",
    resource: "**",
    effect: "deny",
    reason: "absolute paths outside the working directory are forbidden by default",
    source: "builtin",
    conditions: { absoluteOutsideCwd: true },
  },
  {
    id: "write-inside-cwd",
    action: "write",
    resource: "**",
    effect: "ask",
    reason: "writes inside the working directory require approval",
    source: "builtin",
  },
  {
    id: "write-outside-cwd",
    action: "write",
    resource: "../**",
    effect: "deny",
    reason: "writes outside the working directory are forbidden by default",
    source: "builtin",
  },
  {
    id: "edit-inside-cwd",
    action: "edit",
    resource: "**",
    effect: "ask",
    reason: "edits inside the working directory require approval",
    source: "builtin",
  },
  {
    id: "edit-outside-cwd",
    action: "edit",
    resource: "../**",
    effect: "deny",
    reason: "edits outside the working directory are forbidden by default",
    source: "builtin",
  },
  {
    id: "delete",
    action: "delete",
    resource: "**",
    effect: "ask",
    reason: "deletions require approval",
    source: "builtin",
  },
  {
    id: "question-default",
    action: "question",
    resource: "**",
    effect: "allow",
    reason:
      "asking the user a question is permitted; deny `question` to stop an agent prompting",
    source: "builtin",
  },
  {
    id: "doom-loop-default",
    action: "doom_loop",
    resource: "**",
    effect: "ask",
    reason: "a repeated identical action needs approval before it continues",
    source: "builtin",
  },
  {
    id: "exec-danger-force",
    action: "exec",
    resource:
      "/(?:rm -rf|git push --force|git reset --hard|DROP TABLE|kubectl delete)/i",
    effect: "ask",
    reason: "potentially destructive command requires explicit approval",
    source: "builtin",
  },
  {
    id: "exec-default",
    action: "exec",
    resource: "**",
    effect: "ask",
    reason: "shell execution requires approval",
    source: "builtin",
  },
  {
    id: "network-default",
    action: "network",
    resource: "**",
    effect: "ask",
    reason: "network access requires approval",
    source: "builtin",
  },
];

const SOURCE_RANK: Record<RuleSource, number> = {
  builtin: 3,
  project: 2,
  user: 1,
  session: 0,
};

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function escapeRegExpChar(ch: string): string {
  return /[\\^$.*+?()[\]{}|]/.test(ch) ? `\\${ch}` : ch;
}

/**
 * Translate a glob into a regex source. Supports `**`, `*`, `?`, and
 * `{a,b}` alternation. Throws on malformed braces/brackets so invalid rules
 * fail closed at validation time.
 */
function globToRegExpSource(
  pattern: string,
  separatorSensitive: boolean,
): string {
  if (pattern.length === 0) throw new Error("empty glob pattern");
  // `foo/**` also matches `foo` itself.
  if (pattern.endsWith("/**")) {
    const prefix = pattern.slice(0, -3);
    return `(?:${globToRegExpSource(prefix, separatorSensitive)})(?:/.*)?`;
  }
  const single = separatorSensitive ? "[^/]" : ".";
  let out = "";
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i]!;
    if (c === "*") {
      if (pattern[i + 1] === "*") {
        while (pattern[i + 1] === "*") i++;
        if (pattern[i + 1] === "/") {
          i++;
          out += separatorSensitive ? "(?:.*/)?" : "(?:.*)?";
        } else {
          out += ".*";
        }
      } else {
        out += `${single}*`;
      }
    } else if (c === "?") {
      out += single;
    } else if (c === "{") {
      const end = pattern.indexOf("}", i + 1);
      if (end === -1) throw new Error(`unclosed brace in glob: ${pattern}`);
      const inner = pattern.slice(i + 1, end);
      const alts = inner
        .split(",")
        .map((a) => a.trim())
        .filter((a) => a.length > 0);
      if (alts.length === 0) {
        throw new Error(`empty brace group in glob: ${pattern}`);
      }
      out += `(?:${alts
        .map((a) => globToRegExpSource(a, separatorSensitive))
        .join("|")})`;
      i = end;
    } else if (c === "}") {
      throw new Error(`unmatched } in glob: ${pattern}`);
    } else if (c === "[") {
      const end = pattern.indexOf("]", i + 1);
      if (end === -1) throw new Error(`unclosed [ in glob: ${pattern}`);
      const cls = pattern.slice(i, end + 1);
      out += cls;
      i = end;
    } else {
      out += escapeRegExpChar(c);
    }
  }
  return out;
}

function compileGlob(
  pattern: string,
  opts: { separatorSensitive: boolean; caseInsensitive?: boolean },
): RegExp {
  const source = globToRegExpSource(pattern, opts.separatorSensitive);
  try {
    return new RegExp(`^${source}$`, opts.caseInsensitive ? "i" : "");
  } catch (err) {
    throw new Error(
      `invalid glob ${JSON.stringify(pattern)}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

function compileRegexLiteral(pattern: string): RegExp {
  if (!pattern.startsWith("/")) {
    throw new Error(`invalid regex literal: ${pattern}`);
  }
  const last = pattern.lastIndexOf("/");
  if (last <= 0) throw new Error(`invalid regex literal: ${pattern}`);
  const body = pattern.slice(1, last);
  const flags = pattern.slice(last + 1);
  if (!/^[dgimsuvy]*$/.test(flags)) {
    throw new Error(`invalid regex flags: ${flags}`);
  }
  try {
    return new RegExp(body, flags);
  } catch (err) {
    throw new Error(
      `invalid regex ${JSON.stringify(pattern)}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

function compileExecMatcher(resource: string): (target: string) => boolean {
  if (resource === "*" || resource === "**") return () => true;
  if (resource.startsWith("re:")) {
    const body = resource.slice(3);
    let rx: RegExp;
    try {
      rx = new RegExp(body);
    } catch (err) {
      throw new Error(
        `invalid command regex ${JSON.stringify(resource)}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    return (target) => rx.test(target);
  }
  if (resource.startsWith("/")) {
    const rx = compileRegexLiteral(resource);
    return (target) => rx.test(target);
  }
  const rx = compileGlob(resource, {
    separatorSensitive: false,
    caseInsensitive: false,
  });
  return (target) => rx.test(target);
}

function compileNetworkMatcher(resource: string): (target: string) => boolean {
  if (resource === "*" || resource === "**") return () => true;
  const rx = compileGlob(resource, {
    separatorSensitive: false,
    caseInsensitive: true,
  });
  return (target) => {
    if (rx.test(target)) return true;
    const host = hostnameOf(target);
    return host !== undefined && rx.test(host);
  };
}

function hostnameOf(target: string): string | undefined {
  const candidate = /^[a-z][a-z0-9+.-]*:\/\//i.test(target)
    ? target
    : `https://${target}`;
  try {
    return new URL(candidate).hostname;
  } catch {
    return undefined;
  }
}

function compileGenericMatcher(resource: string): (target: string) => boolean {
  if (resource === "*" || resource === "**") return () => true;
  const rx = compileGlob(resource, {
    separatorSensitive: false,
    caseInsensitive: true,
  });
  return (target) => rx.test(target);
}

function validateConditions(
  conditions: PermissionConditions | undefined,
): PermissionConditions | undefined {
  if (conditions === undefined) return undefined;
  if (!isRecord(conditions)) throw new Error("conditions must be an object");
  const out: PermissionConditions = {};
  if (conditions.outsideCwd !== undefined) {
    if (typeof conditions.outsideCwd !== "boolean") {
      throw new Error("conditions.outsideCwd must be a boolean");
    }
    out.outsideCwd = conditions.outsideCwd;
  }
  if (conditions.absoluteOutsideCwd !== undefined) {
    if (typeof conditions.absoluteOutsideCwd !== "boolean") {
      throw new Error("conditions.absoluteOutsideCwd must be a boolean");
    }
    out.absoluteOutsideCwd = conditions.absoluteOutsideCwd;
  }
  if (conditions.commandMatches !== undefined) {
    if (typeof conditions.commandMatches !== "string") {
      throw new Error("conditions.commandMatches must be a string");
    }
    try {
      new RegExp(conditions.commandMatches);
    } catch (err) {
      throw new Error(
        `invalid conditions.commandMatches regex: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    out.commandMatches = conditions.commandMatches;
  }
  if (conditions.startsWith !== undefined) {
    if (typeof conditions.startsWith !== "string") {
      throw new Error("conditions.startsWith must be a string");
    }
    out.startsWith = conditions.startsWith;
  }
  if (conditions.secretTarget !== undefined) {
    if (typeof conditions.secretTarget !== "boolean") {
      throw new Error("conditions.secretTarget must be a boolean");
    }
    out.secretTarget = conditions.secretTarget;
  }
  return out;
}

/** Validate a resource pattern for its action. Throws on any invalid input. */
export function validateResource(
  action: PermissionAction,
  resource: string,
): void {
  if (typeof resource !== "string" || resource.trim().length === 0) {
    throw new Error("resource must be a non-empty string");
  }
  switch (action) {
    case "read":
    case "write":
    case "edit":
    case "delete":
      compileGlob(resource, { separatorSensitive: true });
      return;
    case "exec":
      compileExecMatcher(resource);
      return;
    case "network":
      compileNetworkMatcher(resource);
      return;
    case "spend":
    case "question":
    case "doom_loop":
    case "*":
      compileGenericMatcher(resource);
      return;
  }
}

/**
 * Normalize and validate one rule. `source` is always supplied by the
 * loader so a file cannot claim `builtin` provenance.
 */
export function normalizePermissionRule(
  raw: unknown,
  source: RuleSource,
  origin?: string,
): PermissionRule {
  if (!isRecord(raw)) throw new Error("rule must be an object");
  const id = raw.id;
  if (typeof id !== "string" || id.trim().length === 0) {
    throw new Error("rule.id must be a non-empty string");
  }
  const action = raw.action;
  if (
    typeof action !== "string" ||
    !(PERMISSION_ACTIONS as readonly string[]).includes(action)
  ) {
    throw new Error(`rule.action invalid: ${String(action)}`);
  }
  const effect = raw.effect;
  if (
    typeof effect !== "string" ||
    !(PERMISSION_EFFECTS as readonly string[]).includes(effect)
  ) {
    throw new Error(`rule.effect invalid: ${String(effect)}`);
  }
  const resource = raw.resource;
  if (typeof resource !== "string") {
    throw new Error("rule.resource must be a string");
  }
  const reason = raw.reason;
  if (typeof reason !== "string" || reason.trim().length === 0) {
    throw new Error("rule.reason must be a non-empty string");
  }
  validateResource(action as PermissionAction, resource);

  const out: PermissionRule = {
    id: id.trim(),
    action: action as PermissionAction,
    resource,
    effect: effect as PermissionEffect,
    reason,
    source,
  };
  if (origin !== undefined) out.origin = origin;
  if (raw.origin !== undefined) {
    if (typeof raw.origin !== "string") {
      throw new Error("rule.origin must be a string");
    }
    out.origin = origin ?? raw.origin;
  }
  if (raw.priority !== undefined) {
    if (typeof raw.priority !== "number" || !Number.isFinite(raw.priority)) {
      throw new Error("rule.priority must be a finite number");
    }
    out.priority = raw.priority;
  }
  if (raw.tools !== undefined) {
    if (
      !Array.isArray(raw.tools) ||
      raw.tools.some((t) => typeof t !== "string" || t.length === 0)
    ) {
      throw new Error("rule.tools must be an array of non-empty strings");
    }
    out.tools = [...(raw.tools as string[])];
  }
  if (raw.conditions !== undefined) {
    const cond = validateConditions(raw.conditions as PermissionConditions);
    if (cond) out.conditions = cond;
  }
  if (raw.expiresAt !== undefined) {
    if (typeof raw.expiresAt !== "string" || Number.isNaN(Date.parse(raw.expiresAt))) {
      throw new Error("rule.expiresAt must be an ISO-8601 date string");
    }
    out.expiresAt = raw.expiresAt;
  }
  return out;
}

export function isPermissionRuleExpired(
  rule: PermissionRule,
  nowMs: number = Date.now(),
): boolean {
  return rule.expiresAt !== undefined && Date.parse(rule.expiresAt) <= nowMs;
}

export function validatePermissionRule(
  raw: unknown,
  source: RuleSource,
  origin?: string,
):
  | { ok: true; rule: PermissionRule }
  | { ok: false; error: string } {
  try {
    return { ok: true, rule: normalizePermissionRule(raw, source, origin) };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

interface CanonicalTarget {
  rel: string;
  abs: string;
  inside: boolean;
}

function canonicalTarget(
  cwd: string,
  target: string,
  extraRoots: readonly string[] = [],
): CanonicalTarget {
  const canonicalCwd = canonicalizePath(resolve(cwd));
  // Treat both separators as separators everywhere so Windows-style traversal
  // (`..\\..\\`) is rejected on POSIX too.
  const normalizedInput = (target || ".").replace(/\\/g, "/");
  const abs = canonicalizePath(resolve(cwd, normalizedInput));
  const roots = [canonicalCwd, ...extraRoots.map((root) => canonicalizePath(resolve(cwd, root)))];
  const root = roots.find((candidate) => {
    const relTo = relative(candidate, abs).replace(/\\/g, "/");
    return relTo === "" || (!relTo.startsWith("..") && !isAbsolute(relTo));
  });
  let rel = relative(root ?? canonicalCwd, abs).replace(/\\/g, "/");
  let inside = root !== undefined;
  if (!inside && isAbsolute(rel)) {
    // Different drive on Windows: synthesize a parent-relative form so the
    // outside-cwd deny patterns still match.
    rel = `../${rel.replace(/^[A-Za-z]:\//, "")}`;
  }
  if (rel === "") rel = ".";
  return { rel, abs: abs.replace(/\\/g, "/"), inside };
}

/**
 * Match a canonicalised target path against a path glob relative to cwd.
 * Symlinks and `..` are resolved before matching. Absolute patterns match
 * the canonical absolute path; relative patterns match the canonical
 * cwd-relative path.
 */
export function pathMatches(
  cwd: string,
  pattern: string,
  target: string,
  extraRoots: readonly string[] = [],
): boolean {
  try {
    const normalizedPattern = pattern.replace(/\\/g, "/").replace(/^\.\//, "");
    const { rel, abs } = canonicalTarget(cwd, target, extraRoots);
    const isAbsPattern = normalizedPattern.startsWith("/") ||
      /^[A-Za-z]:\//.test(normalizedPattern);
    const caseInsensitive = process.platform === "win32";
    if (isAbsPattern) {
      const rx = compileGlob(normalizedPattern, {
        separatorSensitive: true,
        caseInsensitive,
      });
      return rx.test(abs);
    }
    const rx = compileGlob(normalizedPattern, {
      separatorSensitive: true,
      caseInsensitive,
    });
    return rx.test(rel);
  } catch {
    return false;
  }
}

/**
 * Secret / audit-key protection. Kept as a hard deny in addition to the
 * builtin rule so an invalid rule set or a wildcard allow can never expose
 * Gateway signing keys.
 */
export function isAuditCredentialTarget(
  req: Pick<PermissionCheck, "action" | "target">,
  cwd: string,
): boolean {
  if (!req.target) return false;
  if (req.action === "exec") {
    return (
      /(?:^|[^a-z0-9_-])data[\\/]keys(?:[\\/]|$|[\s"'`);,])/i.test(
        req.target,
      ) || /lokahi_ed25519\.(?:key|pub)/i.test(req.target)
    );
  }
  const action = req.action as string;
  if (
    action !== "read" &&
    action !== "write" &&
    action !== "edit" &&
    action !== "delete" &&
    action !== "unknown"
  ) {
    return false;
  }
  const keysDir = canonicalizePath(join(cwd, "data", "keys")).replace(/\\/g, "/");
  const target = canonicalTarget(cwd, req.target).abs;
  const prefix = keysDir.endsWith("/") ? keysDir : `${keysDir}/`;
  const caseInsensitive = process.platform === "win32";
  const a = caseInsensitive ? target.toLowerCase() : target;
  const b = caseInsensitive ? keysDir.toLowerCase() : keysDir;
  const p = caseInsensitive ? prefix.toLowerCase() : prefix;
  return a === b || a.startsWith(p);
}

function closingParen(command: string, openIndex: number): number {
  let depth = 0;
  for (let i = openIndex; i < command.length; i++) {
    if (command[i] === "(") depth++;
    else if (command[i] === ")") {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/**
 * Split a shell command line into the simple commands it runs, so exec rules
 * are matched per subcommand instead of against the raw line. Splits on
 * top-level `&&`, `||`, `;`, `|`, `&` and newlines, and also yields commands
 * inside `$(...)` and backtick substitutions. Quoted text stays intact.
 */
export function shellCommandSegments(command: string): string[] {
  const segments: string[] = [];
  let current = "";
  let quote: '"' | "'" | null = null;
  const push = (text: string): void => {
    const trimmed = text.trim();
    if (trimmed.length > 0) segments.push(trimmed);
  };
  for (let i = 0; i < command.length; i++) {
    const ch = command[i]!;
    if (quote !== null) {
      current += ch;
      if (ch === "\\" && quote === '"' && i + 1 < command.length) {
        current += command[++i]!;
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === "\\" && i + 1 < command.length) {
      current += ch + command[++i]!;
      continue;
    }
    if (ch === "$" && command[i + 1] === "(") {
      const end = closingParen(command, i + 1);
      if (end !== -1) {
        for (const part of shellCommandSegments(command.slice(i + 2, end))) push(part);
        current += command.slice(i, end + 1);
        i = end;
        continue;
      }
    }
    if (ch === "`") {
      const end = command.indexOf("`", i + 1);
      if (end !== -1) {
        for (const part of shellCommandSegments(command.slice(i + 1, end))) push(part);
        current += command.slice(i, end + 1);
        i = end;
        continue;
      }
    }
    if (ch === "&" || ch === "|" || ch === ";" || ch === "\n") {
      push(current);
      current = "";
      if ((ch === "&" || ch === "|") && command[i + 1] === ch) i++;
      continue;
    }
    current += ch;
  }
  push(current);
  return segments;
}

function matchRuleResource(
  rule: PermissionRule,
  req: PermissionCheck,
  cwd: string,
  extraRoots: readonly string[] = [],
): boolean {
  const action = req.action as string;
  // A wildcard-action rule may target the tool name (MCP / other tools).
  if (rule.action === "*" && compileGenericMatcher(rule.resource)(req.tool)) {
    return true;
  }
  switch (action) {
    case "read":
    case "write":
    case "edit":
    case "delete":
      return pathMatches(cwd, rule.resource, req.target, extraRoots);
    case "exec":
      return compileExecMatcher(rule.resource)(req.target);
    case "network":
      return compileNetworkMatcher(rule.resource)(req.target);
    case "spend":
      return compileGenericMatcher(rule.resource)(req.target);
    default:
      return (
        compileGenericMatcher(rule.resource)(req.target) ||
        compileGenericMatcher(rule.resource)(req.tool)
      );
  }
}

function ruleMatches(
  rule: PermissionRule,
  req: PermissionCheck,
  cwd: string,
  extraRoots: readonly string[] = [],
): boolean {
  if (rule.action !== "*" && rule.action !== (req.action as PermissionAction)) {
    return false;
  }
  if (rule.tools && !rule.tools.includes(req.tool)) return false;
  const cond = rule.conditions;
  if (cond) {
    if (cond.outsideCwd !== undefined) {
      const inside = canonicalTarget(cwd, req.target, extraRoots).inside;
      if (cond.outsideCwd && inside) return false;
      if (!cond.outsideCwd && !inside) return false;
    }
    if (cond.absoluteOutsideCwd !== undefined) {
      const escapes =
        (req.action as string) === "exec"
          ? commandEscapesWorkspace(cwd, req.target)
          : isAbsoluteEscape(cwd, req.target);
      if (cond.absoluteOutsideCwd && !escapes) return false;
      if (!cond.absoluteOutsideCwd && escapes) return false;
    }
    if (cond.commandMatches !== undefined) {
      let rx: RegExp;
      try {
        rx = new RegExp(cond.commandMatches);
      } catch {
        return false;
      }
      if (!rx.test(req.target)) return false;
    }
    if (cond.startsWith !== undefined && !req.target.startsWith(cond.startsWith)) {
      return false;
    }
    if (cond.secretTarget !== undefined) {
      const secret = isSecretTarget(req);
      if (cond.secretTarget && !secret) return false;
      if (!cond.secretTarget && secret) return false;
    }
  }
  try {
    return matchRuleResource(rule, req, cwd, extraRoots);
  } catch {
    return false;
  }
}

function primaryRule(
  matches: Array<{ rule: PermissionRule; index: number }>,
): { rule: PermissionRule; index: number } {
  return [...matches].sort((a, b) => {
    const pa = a.rule.priority ?? 0;
    const pb = b.rule.priority ?? 0;
    if (pa !== pb) return pb - pa;
    const sa = SOURCE_RANK[a.rule.source];
    const sb = SOURCE_RANK[b.rule.source];
    if (sa !== sb) return sb - sa;
    if (a.index !== b.index) return a.index - b.index;
    return a.rule.id.localeCompare(b.rule.id);
  })[0]!;
}

function decisionForEffect(
  effect: PermissionEffect,
  matches: Array<{ rule: PermissionRule; index: number }>,
): RuleDecision {
  const primary = primaryRule(matches);
  const ids = [...new Set(matches.map((m) => m.rule.id))].sort();
  return {
    allowed: effect !== "deny",
    requiresApproval: effect === "ask",
    effect,
    reason: `${ids.join(", ")}: ${primary.rule.reason}`,
    ruleIds: ids,
  };
}

export interface RuleEvaluationStep {
  rule: PermissionRule;
  /** 0-based position in the loaded rule list (display order only). */
  index: number;
  matched: boolean;
}

export type RuleDecisionSpecial =
  | "invalid_rules"
  | "audit_credential"
  | "default_deny"
  | "rule";

export interface DetailedRuleDecision {
  decision: RuleDecision;
  /** Every evaluated rule in loaded order, matched or not. */
  steps: RuleEvaluationStep[];
  /** Decisive rule id selected deterministically, or null for default-deny. */
  primaryRuleId: string | null;
  special: RuleDecisionSpecial;
}

/**
 * Detailed evaluation for explain traces. Same deny-wins semantics as
 * `evaluatePermissionRules`, plus the ordered per-rule match steps and the
 * deterministic decisive rule id. Order only affects which matching rule's
 * reason is displayed; it can never weaken deny > ask > allow.
 */
export function evaluatePermissionRulesDetailed(
  rules: PermissionRule[],
  req: PermissionCheck,
  opts: { cwd: string; errors?: RuleLoadError[]; extraRoots?: readonly string[]; nowMs?: number },
): DetailedRuleDecision {
  if (opts.errors && opts.errors.length > 0) {
    const first = opts.errors[0]!;
    return {
      decision: {
        allowed: false,
        requiresApproval: false,
        effect: "deny",
        reason: `${INVALID_RULE_REASON}: ${first.source} (${first.origin}): ${first.message}`,
        ruleIds: [],
      },
      steps: [],
      primaryRuleId: null,
      special: "invalid_rules",
    };
  }
  if (isAuditCredentialTarget(req, opts.cwd)) {
    return {
      decision: {
        allowed: false,
        requiresApproval: false,
        effect: "deny",
        reason: AUDIT_KEY_DENY_REASON,
        ruleIds: ["audit-credential-protected"],
      },
      steps: [],
      primaryRuleId: "audit-credential-protected",
      special: "audit_credential",
    };
  }
  const steps: RuleEvaluationStep[] = [];
  const denies: Array<{ rule: PermissionRule; index: number }> = [];
  const asks: Array<{ rule: PermissionRule; index: number }> = [];
  const allows: Array<{ rule: PermissionRule; index: number }> = [];
  const evalTargets =
    req.action === "exec"
      ? [...new Set([req.target, ...shellCommandSegments(req.target)])]
      : [req.target];
  const nowMs = opts.nowMs ?? Date.now();
  for (let index = 0; index < rules.length; index++) {
    const rule = rules[index]!;
    const matched =
      !isPermissionRuleExpired(rule, nowMs) &&
      evalTargets.some((target) =>
        ruleMatches(
          rule,
          target === req.target ? req : { ...req, target },
          opts.cwd,
          opts.extraRoots ?? [],
        ),
      );
    steps.push({ rule, index, matched });
    if (!matched) continue;
    if (rule.effect === "deny") denies.push({ rule, index });
    else if (rule.effect === "ask") asks.push({ rule, index });
    else allows.push({ rule, index });
  }
  if (denies.length > 0) {
    return {
      decision: decisionForEffect("deny", denies),
      steps,
      primaryRuleId: primaryRule(denies).rule.id,
      special: "rule",
    };
  }
  if (asks.length > 0) {
    return {
      decision: decisionForEffect("ask", asks),
      steps,
      primaryRuleId: primaryRule(asks).rule.id,
      special: "rule",
    };
  }
  if (allows.length > 0) {
    return {
      decision: decisionForEffect("allow", allows),
      steps,
      primaryRuleId: primaryRule(allows).rule.id,
      special: "rule",
    };
  }
  return {
    decision: {
      allowed: false,
      requiresApproval: false,
      effect: "deny",
      reason: DEFAULT_DENY_REASON,
      ruleIds: [],
    },
    steps,
    primaryRuleId: null,
    special: "default_deny",
  };
}

/**
 * Evaluate rules with deny-wins precedence:
 * any matching deny -> deny; else any ask -> ask; else any allow -> allow;
 * else default-deny. All denying rule ids are returned sorted.
 */
export function evaluatePermissionRules(
  rules: PermissionRule[],
  req: PermissionCheck,
  opts: { cwd: string; errors?: RuleLoadError[]; extraRoots?: readonly string[]; nowMs?: number },
): RuleDecision {
  return evaluatePermissionRulesDetailed(rules, req, opts).decision;
}

export function evaluateLoadedRules(
  loaded: LoadedPermissionRules,
  req: PermissionCheck,
  cwd: string,
  extraRoots: readonly string[] = [],
): RuleDecision {
  return evaluatePermissionRules(loaded.rules, req, {
    cwd,
    errors: loaded.failClosed ? loaded.errors : undefined,
    extraRoots,
  });
}

export interface LoadPermissionRulesOptions {
  cwd: string;
  homeDir?: string;
  /** Override user rules file (default ~/.dirgha/permissions.json). */
  userFile?: string;
  /** Override project rules file (default <cwd>/.dirgha/permissions.json). */
  projectFile?: string;
  includeBuiltins?: boolean;
  /** Extra rules supplied programmatically (e.g. legacy PolicyRule adapter). */
  extraRules?: unknown[];
  extraSource?: RuleSource;
  extraOrigin?: string;
  /** Session-only rules added by approval answers. */
  sessionRules?: unknown[];
}

function emptyCounts(): Record<RuleSource, number> {
  return { builtin: 0, user: 0, project: 0, session: 0 };
}

function loadRulesFile(
  filePath: string,
  source: RuleSource,
  out: LoadedPermissionRules,
): void {
  if (!existsSync(filePath)) return;
  let text: string;
  try {
    text = readFileSync(filePath, "utf8");
  } catch (err) {
    out.errors.push({
      source,
      origin: filePath,
      message: `unreadable rules file: ${err instanceof Error ? err.message : String(err)}`,
    });
    return;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    out.errors.push({
      source,
      origin: filePath,
      message: `malformed JSON: ${err instanceof Error ? err.message : String(err)}`,
    });
    return;
  }
  let rawRules: unknown;
  if (Array.isArray(parsed)) rawRules = parsed;
  else if (isRecord(parsed) && Array.isArray(parsed.rules)) rawRules = parsed.rules;
  else {
    out.errors.push({
      source,
      origin: filePath,
      message: "rules file must be a JSON array or an object with a rules array",
    });
    return;
  }
  for (let i = 0; i < (rawRules as unknown[]).length; i++) {
    const raw = (rawRules as unknown[])[i];
    const res = validatePermissionRule(raw, source, filePath);
    if (!res.ok) {
      out.errors.push({
        source,
        origin: filePath,
        message: `rule[${i}]: ${res.error}`,
      });
      continue;
    }
    out.rules.push(res.rule);
    out.counts[source]++;
  }
}

/**
 * Load built-in, user, project, and session rules. Any invalid rule or
 * unreadable/malformed file is recorded in `errors` and marks the set
 * fail-closed: evaluation will deny every action with
 * `invalid_permission_rule`.
 */
export function loadPermissionRules(
  opts: LoadPermissionRulesOptions,
): LoadedPermissionRules {
  const out: LoadedPermissionRules = {
    rules: [],
    errors: [],
    failClosed: false,
    counts: emptyCounts(),
  };

  if (opts.includeBuiltins !== false) {
    for (const rule of BUILTIN_PERMISSION_RULES) {
      out.rules.push({ ...rule });
      out.counts.builtin++;
    }
  }

  const home = opts.homeDir ?? homedir();
  const userFile =
    opts.userFile ?? join(home, ".dirgha", "permissions.json");
  const projectFile =
    opts.projectFile ?? join(opts.cwd, ".dirgha", "permissions.json");

  loadRulesFile(userFile, "user", out);
  loadRulesFile(projectFile, "project", out);

  const addList = (
    rawList: unknown[] | undefined,
    source: RuleSource,
    origin: string,
  ): void => {
    if (!rawList) return;
    for (let i = 0; i < rawList.length; i++) {
      const res = validatePermissionRule(rawList[i], source, origin);
      if (!res.ok) {
        out.errors.push({
          source,
          origin,
          message: `rule[${i}]: ${res.error}`,
        });
        continue;
      }
      out.rules.push(res.rule);
      out.counts[source]++;
    }
  };

  addList(opts.extraRules, opts.extraSource ?? "user", opts.extraOrigin ?? "options");
  addList(opts.sessionRules, "session", "session");

  out.failClosed = out.errors.length > 0;
  return out;
}
