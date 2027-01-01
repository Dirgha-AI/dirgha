/**
 * Create a custom agent definition (`dirgha agents create`).
 *
 * Writes the same Markdown + frontmatter file `loadAgentDefinitions`
 * reads: `<cwd>/.dirgha/agents/<name>.md` for a project agent, or
 * `~/.dirgha/agents/<name>.md` for a user agent. The rendered file is
 * run back through the parser before it is written, so a create that
 * returns success always produces a loadable definition.
 */

import { access, mkdir, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  parseAgentDefinition,
  type AgentDefinitionSource,
  type AgentMode,
  type CustomAgentDefinition,
} from "./definitions.js";

export interface CreateAgentDefinitionInput {
  name: string;
  description: string;
  prompt: string;
  model?: string;
  tools?: string[];
  deny?: string[];
  mode?: AgentMode;
  scope?: AgentDefinitionSource;
  cwd?: string;
  userHome?: string;
  force?: boolean;
  knownTools?: Iterable<string>;
}

export interface CreatedAgentDefinition {
  definition: CustomAgentDefinition;
  path: string;
  source: AgentDefinitionSource;
}

export class AgentDefinitionExistsError extends Error {
  constructor(readonly path: string) {
    super(
      `agent definition already exists at ${path} (pass --force to overwrite)`,
    );
    this.name = "AgentDefinitionExistsError";
  }
}

function listItem(value: string): string {
  return JSON.stringify(value);
}

export function renderAgentDefinition(
  input: Pick<
    CreateAgentDefinitionInput,
    "name" | "description" | "prompt" | "model" | "tools" | "deny" | "mode"
  >,
): string {
  const lines = ["---", `name: ${JSON.stringify(input.name)}`];
  lines.push(`description: ${JSON.stringify(input.description)}`);
  if (input.model) lines.push(`model: ${JSON.stringify(input.model)}`);
  const allow = input.tools ?? [];
  const deny = input.deny ?? [];
  if (allow.length > 0 || deny.length > 0) {
    lines.push("tools:");
    if (allow.length > 0) {
      lines.push(`  allow: [${allow.map(listItem).join(", ")}]`);
    }
    if (deny.length > 0) {
      lines.push(`  deny: [${deny.map(listItem).join(", ")}]`);
    }
  }
  if (input.mode) lines.push(`mode: ${input.mode}`);
  lines.push("---");
  lines.push(input.prompt.trim());
  return `${lines.join("\n")}\n`;
}

export async function createAgentDefinition(
  input: CreateAgentDefinitionInput,
): Promise<CreatedAgentDefinition> {
  const scope: AgentDefinitionSource = input.scope ?? "project";
  const root =
    scope === "user"
      ? join(input.userHome ?? homedir(), ".dirgha", "agents")
      : join(input.cwd ?? process.cwd(), ".dirgha", "agents");
  const path = join(root, `${input.name}.md`);
  const text = renderAgentDefinition(input);
  const definition = parseAgentDefinition(text, path, scope, input.knownTools);

  if (!input.force) {
    try {
      await access(path);
      throw new AgentDefinitionExistsError(path);
    } catch (error) {
      if (error instanceof AgentDefinitionExistsError) throw error;
    }
  }
  await mkdir(root, { recursive: true });
  await writeFile(path, text, "utf8");
  return { definition, path, source: scope };
}
