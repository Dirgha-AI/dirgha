/**
 * Markdown-defined custom agents.
 *
 * A custom agent is a `.md` file under `.dirgha/agents/` (project) or
 * `~/.dirgha/agents/` (user) with frontmatter and a prompt body:
 *
 *   ---
 *   name: reviewer
 *   description: Read-only code review
 *   model: deepseek/deepseek-v4.1-flash-1214
 *   tools:
 *     allow: [fs_read, search_grep]
 *     deny: [shell]
 *   ---
 *   You review code. Report findings only.
 *
 * Tool policy is deny-by-default: when `tools` is omitted the agent gets no
 * tools at all. `tools: [a, b]` is shorthand for `tools.allow`. `"*"` in
 * allow means every known tool, still minus anything in deny. Deny always
 * wins over allow.
 */

import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import {
  asString,
  asStringArray,
  parseMarkdownDocument,
} from "./frontmatter.js";
import { errorDetail, listFiles } from "./discovery.js";

export type AgentDefinitionSource = "project" | "user";

export interface AgentToolPolicy {
  allow: string[];
  deny: string[];
}

/** Where an agent may be used: the primary menu, `task` launches, or both. */
export type AgentMode = "primary" | "subagent" | "all";

export type PermissionDecision = "allow" | "ask" | "deny";

/**
 * Rule-model actions that may be given a per-agent decision even though they
 * are not tool names (`question: deny` stops the agent asking the user;
 * `doom_loop: ask` makes a repeated identical action wait for approval).
 */
const AGENT_PERMISSION_ACTIONS = [
  "read",
  "write",
  "edit",
  "delete",
  "exec",
  "network",
  "spend",
  "question",
  "doom_loop",
] as const;

/**
 * Per-agent permission decisions applied after the global rules.
 *
 * Keys are tool names (`shell: deny`) or actions. The `subagent` action
 * decides whether this agent may launch a given agent id: `subagent: deny`
 * blocks every child, `subagent.explore: allow` overrides one id.
 */
export interface AgentPermissions {
  [action: string]: PermissionDecision | undefined;
}

export interface CustomAgentDefinition {
  name: string;
  description: string;
  model?: string;
  tools: AgentToolPolicy;
  prompt: string;
  path: string;
  source: AgentDefinitionSource;
  /** Defaults to `all`. */
  mode?: AgentMode;
  permissions?: AgentPermissions;
  /** Step budget used as the default `maxTurns`. */
  steps?: number;
  hidden?: boolean;
  color?: string;
  disabled?: boolean;
  request?: string;
}

export interface AgentDefinitionIssue {
  path: string;
  message: string;
}

export interface LoadAgentDefinitionsOptions {
  cwd?: string;
  userHome?: string;
  /**
   * Tool names the runtime can actually provide. Unknown names in
   * `tools.allow`/`tools.deny` are refused when this is supplied.
   */
  knownTools?: Iterable<string>;
}

export interface LoadAgentDefinitionsResult {
  agents: CustomAgentDefinition[];
  errors: AgentDefinitionIssue[];
}

export class AgentDefinitionError extends Error {
  constructor(
    readonly path: string,
    message: string,
  ) {
    super(`${path}: ${message}`);
    this.name = "AgentDefinitionError";
  }
}

const NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;

/** Tool names that can modify the working tree; background runs get a worktree. */
export const WRITE_TOOLS: ReadonlySet<string> = new Set([
  "fs_write",
  "fs_edit",
  "shell",
  "git",
  "transactional_write",
]);

export function agentWritesFiles(toolNames: Iterable<string>): boolean {
  for (const name of toolNames) if (WRITE_TOOLS.has(name)) return true;
  return false;
}

/**
 * Parse one agent file. Throws AgentDefinitionError with the file path and
 * a human-readable reason (missing fields, malformed frontmatter, unknown
 * tool names).
 */
export function parseAgentDefinition(
  text: string,
  path: string,
  source: AgentDefinitionSource,
  knownTools?: Iterable<string>,
): CustomAgentDefinition {
  let doc;
  try {
    doc = parseMarkdownDocument(text);
  } catch (error) {
    throw new AgentDefinitionError(
      path,
      error instanceof Error ? error.message : String(error),
    );
  }
  const data = doc.data;
  if (Object.keys(data).length === 0) {
    throw new AgentDefinitionError(
      path,
      "missing frontmatter: start the file with --- and at least name and description",
    );
  }

  const fallbackName = basename(path).replace(/\.md$/i, "");
  const name = asString(data["name"]) ?? fallbackName;
  if (!NAME_PATTERN.test(name)) {
    throw new AgentDefinitionError(
      path,
      `invalid agent name ${JSON.stringify(name)}: use letters, digits, dots, dashes or underscores (max 64)`,
    );
  }

  const description = asString(data["description"]);
  if (!description) {
    throw new AgentDefinitionError(path, "missing required field: description");
  }

  const model = asString(data["model"]);
  const tools = parseToolPolicy(data["tools"], path, knownTools);
  const mode = parseAgentMode(data["mode"], path);
  const permissions = parsePermissions(data["permissions"], path, knownTools);
  const steps = parseSteps(data["steps"], path);
  const hidden = booleanField(data["hidden"], path, "hidden") ?? false;
  const disabled = booleanField(data["disabled"], path, "disabled") ?? false;
  const color = asString(data["color"]);
  const request = asString(data["request"]);

  const prompt = doc.body.length > 0 ? doc.body : (asString(data["prompt"]) ?? "");
  if (prompt.length === 0) {
    throw new AgentDefinitionError(
      path,
      "missing prompt: add instructions below the frontmatter (or a prompt: field)",
    );
  }

  return {
    name,
    description,
    ...(model !== undefined ? { model } : {}),
    tools,
    prompt,
    path,
    source,
    mode,
    permissions,
    ...(steps !== undefined ? { steps } : {}),
    hidden,
    ...(color !== undefined ? { color } : {}),
    disabled,
    ...(request !== undefined ? { request } : {}),
  };
}

function parseToolPolicy(
  value: unknown,
  path: string,
  knownTools?: Iterable<string>,
): AgentToolPolicy {
  let allow: string[] = [];
  let deny: string[] = [];

  if (value === undefined || value === null) {
    return { allow, deny };
  }
  if (Array.isArray(value)) {
    allow = stringList(value, path, "tools");
  } else if (typeof value === "object" && value !== null) {
    const record = value as Record<string, unknown>;
    for (const key of Object.keys(record)) {
      if (key !== "allow" && key !== "deny") {
        throw new AgentDefinitionError(
          path,
          `unknown tools key ${JSON.stringify(key)}: expected allow or deny`,
        );
      }
    }
    if (record["allow"] !== undefined) {
      allow = stringList(record["allow"], path, "tools.allow");
    }
    if (record["deny"] !== undefined) {
      deny = stringList(record["deny"], path, "tools.deny");
    }
  } else {
    throw new AgentDefinitionError(
      path,
      "tools must be a list ([a, b]) or a mapping with allow/deny",
    );
  }

  if (knownTools) {
    const known = new Set(knownTools);
    for (const [field, names] of [
      ["tools.allow", allow],
      ["tools.deny", deny],
    ] as const) {
      for (const name of names) {
        if (name === "*" && field === "tools.allow") continue;
        if (!known.has(name)) {
          throw new AgentDefinitionError(
            path,
            `unknown tool ${JSON.stringify(name)} in ${field}; known tools: ${[...known].sort().join(", ")}`,
          );
        }
      }
    }
  }
  return { allow, deny };
}

function parseAgentMode(value: unknown, path: string): AgentMode {
  if (value === undefined || value === null) return "all";
  const mode = asString(value);
  if (mode !== "primary" && mode !== "subagent" && mode !== "all") {
    throw new AgentDefinitionError(
      path,
      `invalid mode ${JSON.stringify(mode ?? String(value))}: expected primary, subagent or all`,
    );
  }
  return mode;
}

function parsePermissions(
  value: unknown,
  path: string,
  knownTools?: Iterable<string>,
): AgentPermissions {
  if (value === undefined || value === null) return {};
  if (typeof value !== "object" || Array.isArray(value)) {
    throw new AgentDefinitionError(
      path,
      "permissions must be a mapping of action to allow, ask or deny",
    );
  }
  const known = knownTools ? new Set(knownTools) : undefined;
  const permissions: AgentPermissions = {};
  for (const [action, raw] of Object.entries(value as Record<string, unknown>)) {
    const decision = asString(raw);
    if (decision !== "allow" && decision !== "ask" && decision !== "deny") {
      throw new AgentDefinitionError(
        path,
        `invalid permission for ${JSON.stringify(action)} (${JSON.stringify(raw)}): expected allow, ask or deny`,
      );
    }
    const isSubagentAction = action === "subagent" || action.startsWith("subagent.");
    const isRuleAction = (AGENT_PERMISSION_ACTIONS as readonly string[]).includes(action);
    if (known && !isSubagentAction && !isRuleAction && !known.has(action)) {
      throw new AgentDefinitionError(
        path,
        `unknown tool ${JSON.stringify(action)} in permissions; known tools: ${[...known].sort().join(", ")}`,
      );
    }
    permissions[action] = decision;
  }
  return permissions;
}

function booleanField(value: unknown, path: string, field: string): boolean | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value === "boolean") return value;
  const text = asString(value);
  if (text === "true") return true;
  if (text === "false") return false;
  throw new AgentDefinitionError(path, `${field} must be true or false`);
}

function parseSteps(value: unknown, path: string): number | undefined {
  if (value === undefined || value === null) return undefined;
  const steps = typeof value === "number" ? value : Number(asString(value));
  if (!Number.isInteger(steps) || steps < 1) {
    throw new AgentDefinitionError(path, "steps must be a positive integer");
  }
  return steps;
}

function stringList(value: unknown, path: string, field: string): string[] {
  const list = asStringArray(value);
  if (!list) {
    throw new AgentDefinitionError(path, `${field} must be a list of tool names`);
  }
  for (const item of list) {
    if (item.trim().length === 0) {
      throw new AgentDefinitionError(path, `${field} contains an empty tool name`);
    }
  }
  return list;
}

/**
 * Resolve the tools an agent may actually use: allow (or every known tool
 * for `*`), restricted to known names, minus deny. Sorted for stable output.
 */
export function effectiveAgentTools(
  definition: Pick<CustomAgentDefinition, "tools">,
  knownTools: Iterable<string>,
): string[] {
  const known = [...new Set(knownTools)].sort();
  const allow = new Set(definition.tools.allow);
  const deny = new Set(definition.tools.deny);
  const wildcard = allow.has("*");
  return known.filter((name) => (wildcard || allow.has(name)) && !deny.has(name));
}

/** A built-in named agent, present in every session without a definition file. */
export interface BuiltinAgentDefinition {
  name: string;
  description: string;
  mode: AgentMode;
  hidden: boolean;
  tools: AgentToolPolicy;
  permissions: AgentPermissions;
  prompt: string;
  model?: string;
  steps?: number;
  disabled?: boolean;
}

/** The fields a launch decision needs, whichever source the agent came from. */
export interface AgentProfile {
  name: string;
  description: string;
  tools: AgentToolPolicy;
  prompt: string;
  mode: AgentMode;
  permissions: AgentPermissions;
  hidden: boolean;
  disabled: boolean;
  model?: string;
  steps?: number;
}

const READ_ONLY_TOOLS = [
  "fs_read",
  "search_grep",
  "search_glob",
  "go_to_definition",
  "find_references",
  "hover_documentation",
  "document_symbols",
];

/**
 * The built-in roster: `build` and `plan` are primary agents a user picks,
 * `explore` and `general` are launched through `task`, and `compaction`,
 * `summary` and `title` are hidden maintenance profiles.
 *
 * `explore` has no write tool and no `task`, so it cannot modify the tree or
 * spawn another agent.
 */
export const BUILTIN_AGENTS: readonly BuiltinAgentDefinition[] = [
  {
    name: "build",
    description: "Default agent with all tools enabled.",
    mode: "primary",
    hidden: false,
    tools: { allow: ["*"], deny: [] },
    permissions: {},
    prompt: "You are the build agent. Implement the requested change with the available tools.",
  },
  {
    name: "plan",
    description: "Read-only analysis agent for planning without changing files.",
    mode: "primary",
    hidden: false,
    tools: { allow: READ_ONLY_TOOLS, deny: ["fs_write", "fs_edit", "shell", "git", "task"] },
    permissions: {},
    prompt: "You are the plan agent. Inspect the code and propose a plan; do not modify files.",
  },
  {
    name: "explore",
    description: "Fast read-only agent for exploring a codebase.",
    mode: "subagent",
    hidden: false,
    tools: { allow: READ_ONLY_TOOLS, deny: ["task"] },
    permissions: {},
    prompt: "You are the explore agent. Search and read the codebase and report what you find; do not change files or spawn agents.",
  },
  {
    name: "general",
    description: "General-purpose agent for multi-step tasks.",
    mode: "subagent",
    hidden: false,
    tools: { allow: ["*"], deny: [] },
    permissions: {},
    prompt: "You are a general-purpose agent. Complete the requested task and report the result.",
  },
  {
    name: "compaction",
    description: "Hidden maintenance agent that summarises a conversation for compaction.",
    mode: "subagent",
    hidden: true,
    tools: { allow: ["fs_read"], deny: [] },
    permissions: {},
    prompt: "Summarise the conversation into the key facts needed to continue the task.",
  },
  {
    name: "summary",
    description: "Hidden maintenance agent that writes a session summary.",
    mode: "subagent",
    hidden: true,
    tools: { allow: ["fs_read"], deny: [] },
    permissions: {},
    prompt: "Write a short summary of the session for the record.",
  },
  {
    name: "title",
    description: "Hidden maintenance agent that names a session.",
    mode: "subagent",
    hidden: true,
    tools: { allow: [], deny: [] },
    permissions: {},
    prompt: "Return a short session title on one line.",
  },
];

export function toAgentProfile(
  definition: CustomAgentDefinition | BuiltinAgentDefinition,
): AgentProfile {
  return {
    name: definition.name,
    description: definition.description,
    tools: definition.tools,
    prompt: definition.prompt,
    mode: definition.mode ?? "all",
    permissions: definition.permissions ?? {},
    hidden: definition.hidden === true,
    disabled: definition.disabled === true,
    ...(definition.model !== undefined ? { model: definition.model } : {}),
    ...(definition.steps !== undefined ? { steps: definition.steps } : {}),
  };
}

/** Resolve a named agent: a custom definition first, then a built-in. */
export function resolveAgentProfile(
  name: string,
  customAgents: readonly CustomAgentDefinition[] = [],
): AgentProfile | undefined {
  const custom = findAgentDefinition(customAgents, name);
  if (custom) return toAgentProfile(custom);
  const wanted = name.trim().toLowerCase();
  const builtin = BUILTIN_AGENTS.find((agent) => agent.name === wanted);
  return builtin ? toAgentProfile(builtin) : undefined;
}

/** Agents usable in a mode; hidden maintenance profiles are left out by default. */
export function agentsForMode(
  mode: "primary" | "subagent",
  customAgents: readonly CustomAgentDefinition[] = [],
  opts: { includeHidden?: boolean } = {},
): AgentProfile[] {
  const byName = new Map<string, AgentProfile>();
  for (const builtin of BUILTIN_AGENTS) byName.set(builtin.name, toAgentProfile(builtin));
  for (const custom of customAgents) byName.set(custom.name.toLowerCase(), toAgentProfile(custom));
  return [...byName.values()]
    .filter((agent) => !agent.disabled)
    .filter((agent) => opts.includeHidden === true || !agent.hidden)
    .filter((agent) => agent.mode === mode || agent.mode === "all")
    .sort((a, b) => a.name.localeCompare(b.name));
}

export function permissionFor(
  permissions: AgentPermissions | undefined,
  action: string,
): PermissionDecision | undefined {
  return permissions?.[action];
}

/**
 * The `subagent` permission for one agent id: an exact `subagent.<id>` rule,
 * then `subagent.*`, then the blanket `subagent` action, then allow.
 */
export function subagentPermission(
  permissions: AgentPermissions | undefined,
  agentId: string,
): PermissionDecision {
  if (!permissions) return "allow";
  const wanted = agentId.trim().toLowerCase();
  const exact = permissions[`subagent.${wanted}`];
  if (exact !== undefined) return exact;
  const any = permissions["subagent.*"];
  if (any !== undefined) return any;
  return permissions["subagent"] ?? "allow";
}

/** Case-insensitive lookup; an unambiguous prefix is accepted. */
export function findAgentDefinition(
  agents: readonly CustomAgentDefinition[],
  name: string,
): CustomAgentDefinition | undefined {
  const wanted = name.trim().toLowerCase();
  if (wanted.length === 0) return undefined;
  const exact = agents.find((agent) => agent.name.toLowerCase() === wanted);
  if (exact) return exact;
  const prefixed = agents.filter((agent) => agent.name.toLowerCase().startsWith(wanted));
  return prefixed.length === 1 ? prefixed[0] : undefined;
}

/** Load user agents first, then project agents (project wins on name). */
export async function loadAgentDefinitions(
  opts: LoadAgentDefinitionsOptions = {},
): Promise<LoadAgentDefinitionsResult> {
  const cwd = opts.cwd ?? process.cwd();
  const home = opts.userHome ?? homedir();
  const errors: AgentDefinitionIssue[] = [];
  const byName = new Map<string, CustomAgentDefinition>();

  // `.opencode/agents` and `~/.config/opencode/agents` are compatibility
  // roots: Dirgha's own directories win on a name clash, and a compat file
  // shadowed by a native one is not reported as a duplicate.
  const roots: Array<[string, AgentDefinitionSource, boolean]> = [
    [join(home, ".config", "opencode", "agents"), "user", true],
    [join(home, ".dirgha", "agents"), "user", false],
    [join(cwd, ".opencode", "agents"), "project", true],
    [join(cwd, ".dirgha", "agents"), "project", false],
  ];
  const nativeNames = new Set<string>();
  for (const [root, source, compat] of roots) {
    const files = await listFiles(root, (name) => name.toLowerCase().endsWith(".md"));
    for (const file of files) {
      let text: string;
      try {
        text = await readFile(file, "utf8");
      } catch (error) {
        errors.push({
          path: file,
          message: `cannot read file: ${error instanceof Error ? error.message : String(error)}`,
        });
        continue;
      }
      try {
        const definition = parseAgentDefinition(text, file, source, opts.knownTools);
        const key = definition.name.toLowerCase();
        const existing = byName.get(key);
        if (existing && existing.source === source && !compat && nativeNames.has(key)) {
          errors.push({
            path: file,
            message: `duplicate agent name ${JSON.stringify(definition.name)} (already defined at ${existing.path}); keeping ${file}`,
          });
        }
        if (!compat) nativeNames.add(key);
        byName.set(key, definition);
      } catch (error) {
        errors.push({
          path: file,
          message: errorDetail(error, file),
        });
      }
    }
  }

  return {
    agents: [...byName.values()].sort((a, b) => a.name.localeCompare(b.name)),
    errors,
  };
}
