/**
 * Distill a reusable skill from a session transcript or text fixture.
 *
 * The output is a conventional `<root>/.dirgha/skills/<name>/SKILL.md`
 * with the same YAML-lite frontmatter the existing skill loader parses
 * (name, description, version, platforms, triggers.keywords). Project
 * scope writes under the working directory; user scope writes under
 * `~/.dirgha/skills/`.
 */

import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { homedir } from "node:os";
import { parseSkill, type Skill } from "./loader.js";

export interface SkillSourceMessage {
  role: string;
  content: unknown;
}

export interface DistillSkillOptions {
  name: string;
  description?: string;
  keywords?: string[];
  messages?: SkillSourceMessage[];
  sourceText?: string;
  sourceLabel?: string;
  scope?: "project" | "user";
  cwd?: string;
  userHome?: string;
  version?: string;
  overwrite?: boolean;
}

export interface DistillSkillResult {
  name: string;
  description: string;
  keywords: string[];
  path: string;
  directory: string;
  markdown: string;
  skill: Skill;
}

const SKILL_NAME_RE = /^[a-z0-9][a-z0-9_-]*$/;

export function normalizeSkillName(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[\s_]+/g, "-")
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-+|-+$/g, "");
}

function oneLine(text: string, max = 180): string {
  return text.replace(/\s+/g, " ").trim().slice(0, max);
}

function cleanSourceLine(text: string): string {
  return oneLine(text, 240)
    .replace(/\bTODO\b/gi, "")
    .replace(/\bTBD\b/gi, "")
    .replace(/\s+/g, " ")
    .trim();
}

export function messageText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === "string") return part;
        if (part && typeof part === "object") {
          const rec = part as Record<string, unknown>;
          if (typeof rec.text === "string") return rec.text;
          if (typeof rec.content === "string") return rec.content;
        }
        return "";
      })
      .filter(Boolean)
      .join("\n");
  }
  if (content && typeof content === "object") {
    const rec = content as Record<string, unknown>;
    if (typeof rec.text === "string") return rec.text;
    if (typeof rec.content === "string") return rec.content;
  }
  return "";
}

/**
 * Parse a JSON session log, JSON message array, JSONL session file or
 * plain text fixture into messages.
 */
export function extractMessagesFromSource(raw: string): SkillSourceMessage[] {
  const trimmed = raw.trim();
  if (!trimmed) return [];

  if (trimmed.startsWith("[") || trimmed.startsWith("{")) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      const direct = messagesFromUnknown(parsed);
      if (direct.length > 0) return direct;
    } catch {
      /* fall through to JSONL / plain text */
    }
  }

  if (trimmed.includes("\n")) {
    const jsonl: SkillSourceMessage[] = [];
    for (const line of trimmed.split(/\r?\n/)) {
      const candidate = line.trim();
      if (!candidate.startsWith("{")) continue;
      try {
        const entry: unknown = JSON.parse(candidate);
        jsonl.push(...messagesFromUnknown(entry));
      } catch {
        /* ignore non-JSON line */
      }
    }
    if (jsonl.length > 0) return jsonl;
  }

  return [{ role: "user", content: raw }];
}

function messagesFromUnknown(value: unknown): SkillSourceMessage[] {
  if (Array.isArray(value)) {
    return value.flatMap((item) => messagesFromUnknown(item));
  }
  if (!value || typeof value !== "object") return [];
  const rec = value as Record<string, unknown>;
  if (rec.type === "message" && rec.message && typeof rec.message === "object") {
    return messagesFromUnknown(rec.message);
  }
  if (Array.isArray(rec.messages)) {
    return messagesFromUnknown(rec.messages);
  }
  if (typeof rec.role === "string" && rec.content !== undefined) {
    return [{ role: rec.role, content: rec.content }];
  }
  return [];
}

export async function readSkillSource(path: string): Promise<SkillSourceMessage[]> {
  const raw = await readFile(path, "utf8");
  return extractMessagesFromSource(raw);
}

function defaultDescription(name: string, userTexts: string[], label?: string): string {
  const first = userTexts.map(cleanSourceLine).find(Boolean);
  if (first) return first.length > 140 ? `${first.slice(0, 137)}...` : first;
  if (label) return `Reusable workflow distilled from ${label} for ${name}.`;
  return `Reusable workflow distilled for ${name}.`;
}

function deriveKeywords(name: string, explicit: string[] | undefined, description: string): string[] {
  const out: string[] = [];
  const push = (raw: string): void => {
    const kw = oneLine(raw, 40).toLowerCase();
    if (!kw) return;
    if (!out.includes(kw)) out.push(kw);
  };
  for (const kw of explicit ?? []) {
    for (const part of kw.split(",")) push(part);
  }
  for (const token of name.split(/[-_]+/)) {
    if (token.length >= 2) push(token);
  }
  if (out.length === 0) {
    const fallback = description
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter((t) => t.length >= 4)
      .slice(0, 3);
    for (const token of fallback) push(token);
  }
  if (out.length === 0) push(name);
  return out.slice(0, 8);
}

function uniqueLines(lines: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const line of lines) {
    const cleaned = cleanSourceLine(line);
    if (!cleaned) continue;
    const key = cleaned.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(cleaned);
  }
  return out;
}

function collectSteps(userTexts: string[]): string[] {
  const direct = uniqueLines(userTexts);
  if (direct.length > 1) return direct.slice(0, 8);
  const expanded: string[] = [];
  for (const text of userTexts) {
    for (const line of text.split(/\r?\n/)) {
      const stripped = line.replace(/^\s*(?:[-*]|\d+[.)])\s*/, "").trim();
      if (stripped) expanded.push(stripped);
    }
  }
  const steps = uniqueLines(expanded);
  if (steps.length > 0) return steps.slice(0, 8);
  return ["Review the task context and apply the distilled workflow."];
}

export function renderSkillMarkdown(args: {
  name: string;
  description: string;
  keywords: string[];
  userTexts: string[];
  assistantTexts: string[];
  sourceLabel?: string;
  version?: string;
}): string {
  const description = oneLine(args.description, 200);
  const steps = collectSteps(args.userTexts);
  const notes = uniqueLines(args.assistantTexts).slice(0, 5);
  const frontmatter = [
    "---",
    `name: ${args.name}`,
    `description: ${description}`,
    `version: ${args.version ?? "1.0.0"}`,
    "platforms: [cli, daemon, gateway, acp]",
    "triggers:",
    `  keywords: [${args.keywords.join(", ")}]`,
    "---",
    "",
  ].join("\n");

  const body: string[] = [
    `# ${args.name}`,
    "",
    "## When to use",
    "",
    description,
    "",
    "## Steps",
    "",
    ...steps.map((step, index) => `${index + 1}. ${step}`),
    "",
  ];
  if (notes.length > 0) {
    body.push("## Notes", "", ...notes.map((note) => `- ${note}`), "");
  }
  body.push(
    "## Verification",
    "",
    "- Confirm the outcome with the repository's tests or acceptance check.",
    "- Record any follow-up caveats in the project memory file.",
    "",
  );
  if (args.sourceLabel) {
    body.push(`<!-- distilled from ${oneLine(args.sourceLabel, 120)} -->`, "");
  }
  return `${frontmatter}${body.join("\n")}`;
}

export async function distillSkill(opts: DistillSkillOptions): Promise<DistillSkillResult> {
  const name = normalizeSkillName(opts.name);
  if (!name || !SKILL_NAME_RE.test(name)) {
    throw new Error(
      `Invalid skill name "${opts.name}". Use lowercase letters, digits, dash or underscore.`,
    );
  }

  const messages: SkillSourceMessage[] = [
    ...(opts.messages ?? []),
    ...(opts.sourceText ? extractMessagesFromSource(opts.sourceText) : []),
  ];
  const userTexts = messages
    .filter((m) => m.role === "user")
    .map((m) => messageText(m.content))
    .filter((t) => t.trim().length > 0);
  const assistantTexts = messages
    .filter((m) => m.role === "assistant")
    .map((m) => messageText(m.content))
    .filter((t) => t.trim().length > 0);

  const description = oneLine(
    opts.description?.trim() || defaultDescription(name, userTexts, opts.sourceLabel),
    200,
  );
  const keywords = deriveKeywords(name, opts.keywords, description);
  const markdown = renderSkillMarkdown({
    name,
    description,
    keywords,
    userTexts,
    assistantTexts,
    sourceLabel: opts.sourceLabel,
    version: opts.version,
  });

  const cwd = resolve(opts.cwd ?? process.cwd());
  const home = opts.userHome ?? homedir();
  const scope = opts.scope ?? "project";
  const root = scope === "user" ? join(home, ".dirgha", "skills") : join(cwd, ".dirgha", "skills");
  const directory = join(root, name);
  const path = join(directory, "SKILL.md");

  const exists = await stat(path).then((s) => s.isFile()).catch(() => false);
  if (exists && !opts.overwrite) {
    throw new Error(`Skill "${name}" already exists at ${path}. Pass --force to overwrite.`);
  }

  await mkdir(directory, { recursive: true });
  await writeFile(path, markdown, "utf8");

  const parsed = parseSkill(markdown, path, scope === "user" ? "user" : "project");
  if (!parsed) {
    throw new Error(`Generated skill "${name}" failed frontmatter validation.`);
  }
  return {
    name,
    description,
    keywords,
    path,
    directory,
    markdown,
    skill: parsed,
  };
}
