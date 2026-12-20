/**
 * Markdown/TOML-defined custom slash commands.
 *
 * A command lives under `.dirgha/commands/` (project) or
 * `~/.dirgha/commands/` (user):
 *
 *   ---
 *   name: fix
 *   description: Fix a reported issue
 *   arguments: [file, note]
 *   ---
 *   Fix $note in $file. Full request: $ARGUMENTS
 *
 * Substitution: `$ARGUMENTS` / `{{arguments}}` expand to every argument,
 * `$1`..`$9` to positional arguments, and `$name` / `{{name}}` to the
 * positional slot declared in `arguments`. When the template contains no
 * placeholder at all, the arguments are appended so `/fix src/a.ts typo`
 * still carries its input.
 *
 * `.toml` files are accepted with flat keys only:
 *
 *   name = "fix"
 *   description = "Fix a reported issue"
 *   arguments = ["file", "note"]
 *   prompt = """Fix $note in $file"""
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
import type { AgentDefinitionIssue, AgentDefinitionSource } from "./definitions.js";

export interface CustomCommandDefinition {
  name: string;
  description: string;
  arguments: string[];
  prompt: string;
  path: string;
  source: AgentDefinitionSource;
}

export interface LoadCustomCommandsOptions {
  cwd?: string;
  userHome?: string;
}

export interface LoadCustomCommandsResult {
  commands: CustomCommandDefinition[];
  errors: AgentDefinitionIssue[];
}

export class CommandDefinitionError extends Error {
  constructor(
    readonly path: string,
    message: string,
  ) {
    super(`${path}: ${message}`);
    this.name = "CommandDefinitionError";
  }
}

const NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
const ARGUMENT_PATTERN = /^[A-Za-z_][A-Za-z0-9_-]*$/;

/** Parse one `.md` or `.toml` command file. */
export function parseCommandDefinition(
  text: string,
  path: string,
  source: AgentDefinitionSource,
): CustomCommandDefinition {
  const isToml = path.toLowerCase().endsWith(".toml");
  const fallbackName = basename(path).replace(/\.(md|toml)$/i, "");
  let data: Record<string, unknown>;
  let body = "";

  if (isToml) {
    try {
      data = parseTomlLite(text);
    } catch (error) {
      throw new CommandDefinitionError(
        path,
        error instanceof Error ? error.message : String(error),
      );
    }
  } else {
    try {
      const doc = parseMarkdownDocument(text);
      data = doc.data;
      body = doc.body;
    } catch (error) {
      throw new CommandDefinitionError(
        path,
        error instanceof Error ? error.message : String(error),
      );
    }
    if (Object.keys(data).length === 0) {
      throw new CommandDefinitionError(
        path,
        "missing frontmatter: start the file with --- and at least description",
      );
    }
  }

  const name = asString(data["name"]) ?? fallbackName;
  if (!NAME_PATTERN.test(name)) {
    throw new CommandDefinitionError(
      path,
      `invalid command name ${JSON.stringify(name)}: use letters, digits, dots, dashes or underscores (max 64)`,
    );
  }

  const description = asString(data["description"]);
  if (!description) {
    throw new CommandDefinitionError(path, "missing required field: description");
  }

  const argsValue = data["arguments"];
  let argumentNames: string[] = [];
  if (argsValue !== undefined) {
    const list = asStringArray(argsValue);
    if (list) argumentNames = list;
    else if (typeof argsValue === "string") {
      argumentNames = argsValue
        .split(/[\s,]+/)
        .map((part) => part.trim())
        .filter(Boolean);
    } else {
      throw new CommandDefinitionError(
        path,
        "arguments must be a list of names ([file, note]) or a space-separated string",
      );
    }
    for (const argument of argumentNames) {
      if (!ARGUMENT_PATTERN.test(argument)) {
        throw new CommandDefinitionError(
          path,
          `invalid argument name ${JSON.stringify(argument)}: use letters, digits, dashes or underscores, starting with a letter`,
        );
      }
    }
    if (new Set(argumentNames).size !== argumentNames.length) {
      throw new CommandDefinitionError(path, "arguments contains a duplicate name");
    }
  }

  const prompt = body.length > 0 ? body : (asString(data["prompt"]) ?? "");
  if (prompt.length === 0) {
    throw new CommandDefinitionError(
      path,
      "missing prompt: add the template below the frontmatter (or a prompt field)",
    );
  }

  return { name, description, arguments: argumentNames, prompt, path, source };
}

/**
 * Expand placeholders in a command template. Unknown placeholders are left
 * untouched so a literal `$5` in prose does not silently disappear.
 */
export function substituteCommandArguments(
  template: string,
  args: readonly string[],
  argumentNames: readonly string[] = [],
): string {
  const all = args.join(" ");
  let used = false;
  let out = template;

  out = out.replace(/\$ARGUMENTS\b|\{\{\s*arguments\s*\}\}/g, () => {
    used = true;
    return all;
  });
  out = out.replace(/\$([1-9])\b/g, (_match, digit: string) => {
    used = true;
    return args[Number(digit) - 1] ?? "";
  });

  argumentNames.forEach((name, index) => {
    const value = args[index] ?? "";
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    for (const pattern of [
      new RegExp(`\\$${escaped}\\b`, "g"),
      new RegExp(`\\{\\{\\s*${escaped}\\s*\\}\\}`, "g"),
    ]) {
      out = out.replace(pattern, () => {
        used = true;
        return value;
      });
    }
  });

  if (!used && args.length > 0) {
    out = `${out.trimEnd()}\n\n${all}`;
  }
  return out;
}

/** Render a command with its invocation arguments into a prompt. */
export function renderCommandPrompt(
  definition: Pick<CustomCommandDefinition, "prompt" | "arguments">,
  args: readonly string[],
): string {
  return substituteCommandArguments(definition.prompt, args, definition.arguments);
}

/** Load user commands first, then project commands (project wins on name). */
export async function loadCustomCommands(
  opts: LoadCustomCommandsOptions = {},
): Promise<LoadCustomCommandsResult> {
  const cwd = opts.cwd ?? process.cwd();
  const home = opts.userHome ?? homedir();
  const errors: AgentDefinitionIssue[] = [];
  const byName = new Map<string, CustomCommandDefinition>();

  const roots: Array<[string, AgentDefinitionSource]> = [
    [join(home, ".dirgha", "commands"), "user"],
    [join(cwd, ".dirgha", "commands"), "project"],
  ];
  for (const [root, source] of roots) {
    const files = await listFiles(root, (name) => /\.(md|toml)$/i.test(name));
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
        const definition = parseCommandDefinition(text, file, source);
        const key = definition.name.toLowerCase();
        const existing = byName.get(key);
        if (existing && existing.source === source) {
          errors.push({
            path: file,
            message: `duplicate command name ${JSON.stringify(definition.name)} (already defined at ${existing.path}); keeping ${file}`,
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
    commands: [...byName.values()].sort((a, b) => a.name.localeCompare(b.name)),
    errors,
  };
}

/**
 * Flat TOML subset: `key = value` with strings (basic/literal, single- or
 * multi-line), string arrays, booleans and numbers. Tables are refused
 * because command files are intentionally a single flat record.
 */
export function parseTomlLite(text: string): Record<string, unknown> {
  const lines = text.replace(/\r\n/g, "\n").replace(/\r/g, "\n").split("\n");
  const out: Record<string, unknown> = {};
  let i = 0;
  while (i < lines.length) {
    const line = lines[i]!;
    const trimmed = line.trim();
    i++;
    if (trimmed.length === 0 || trimmed.startsWith("#")) continue;
    if (trimmed.startsWith("[")) {
      throw new Error("TOML tables are not supported in command files; use flat keys");
    }
    const eq = findTopLevelEquals(trimmed);
    if (eq < 0) {
      throw new Error(`expected "key = value", got ${JSON.stringify(trimmed)}`);
    }
    const key = trimmed.slice(0, eq).trim();
    if (!/^[A-Za-z0-9_-]+$/.test(key)) {
      throw new Error(`invalid TOML key ${JSON.stringify(key)}`);
    }
    if (key in out) {
      throw new Error(`duplicate TOML key ${JSON.stringify(key)}`);
    }
    let rest = trimmed.slice(eq + 1).trim();
    if (rest.startsWith('"""') || rest.startsWith("'''")) {
      const delimiter = rest.slice(0, 3);
      let value = rest.slice(3);
      const collected: string[] = [];
      const inlineEnd = value.indexOf(delimiter);
      if (inlineEnd >= 0) {
        collected.push(value.slice(0, inlineEnd));
      } else {
        collected.push(value);
        let closed = false;
        while (i < lines.length) {
          const next = lines[i]!;
          i++;
          const end = next.indexOf(delimiter);
          if (end >= 0) {
            collected.push(next.slice(0, end));
            closed = true;
            break;
          }
          collected.push(next);
        }
        if (!closed) throw new Error(`unterminated TOML multi-line string for ${key}`);
      }
      value = collected.join("\n");
      out[key] = delimiter === '"""' ? unescapeBasic(value) : value;
      continue;
    }
    out[key] = parseTomlValue(rest);
  }
  return out;
}

function findTopLevelEquals(line: string): number {
  let quote: string | null = null;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (quote) {
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === "=") return i;
  }
  return -1;
}

function parseTomlValue(raw: string): unknown {
  const value = raw.trim();
  if (value.startsWith('"')) {
    if (!value.endsWith('"') || value.length < 2) {
      throw new Error(`unterminated TOML string ${JSON.stringify(value)}`);
    }
    return unescapeBasic(value.slice(1, -1));
  }
  if (value.startsWith("'")) {
    if (!value.endsWith("'") || value.length < 2) {
      throw new Error(`unterminated TOML string ${JSON.stringify(value)}`);
    }
    return value.slice(1, -1);
  }
  if (value.startsWith("[")) {
    if (!value.endsWith("]")) {
      throw new Error("TOML array is missing its closing ']'");
    }
    const inner = value.slice(1, -1).trim();
    if (inner.length === 0) return [];
    return splitTomlArray(inner).map((part) => parseTomlValue(part));
  }
  if (value === "true") return true;
  if (value === "false") return false;
  if (/^-?\d+(\.\d+)?$/.test(value)) return Number(value);
  throw new Error(`unsupported TOML value ${JSON.stringify(value)} (quote strings)`);
}

function splitTomlArray(raw: string): string[] {
  const parts: string[] = [];
  let buffer = "";
  let quote: string | null = null;
  for (const ch of raw) {
    if (quote) {
      buffer += ch;
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      buffer += ch;
      continue;
    }
    if (ch === ",") {
      if (buffer.trim()) parts.push(buffer.trim());
      buffer = "";
      continue;
    }
    buffer += ch;
  }
  if (quote) throw new Error("unterminated quote inside TOML array");
  if (buffer.trim()) parts.push(buffer.trim());
  return parts;
}

function unescapeBasic(raw: string): string {
  return raw.replace(/\\(["\\nrt])/g, (_match, ch: string) => {
    switch (ch) {
      case "n":
        return "\n";
      case "r":
        return "\r";
      case "t":
        return "\t";
      default:
        return ch;
    }
  });
}
