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

export interface CustomAgentDefinition {
  name: string;
  description: string;
  model?: string;
  tools: AgentToolPolicy;
  prompt: string;
  path: string;
  source: AgentDefinitionSource;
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

  const roots: Array<[string, AgentDefinitionSource]> = [
    [join(home, ".dirgha", "agents"), "user"],
    [join(cwd, ".dirgha", "agents"), "project"],
  ];
  for (const [root, source] of roots) {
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
        if (existing && existing.source === source) {
          errors.push({
            path: file,
            message: `duplicate agent name ${JSON.stringify(definition.name)} (already defined at ${existing.path}); keeping ${file}`,
          });
        }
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
