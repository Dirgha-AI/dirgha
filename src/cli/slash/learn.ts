/**
 * /learn — distill a reusable skill from the current session, a stored
 * session, or a JSON/text fixture.
 *
 * Usage:
 *   /learn <name> [--from <file>] [--session <id>] [--description <text>]
 *                 [--keywords a,b] [--user] [--force]
 *
 * Writes a valid SKILL.md under `.dirgha/skills/<name>/` (project) or
 * `~/.dirgha/skills/<name>/` (--user) that the existing skill loader
 * discovers on the next turn.
 */

import { homedir } from "node:os";
import { resolve } from "node:path";
import type { SlashCommand } from "./types.js";
import {
  distillSkill,
  readSkillSource,
  type SkillSourceMessage,
} from "../../skills/learn.js";

function usage(): string {
  return [
    "Usage:",
    "  /learn <name> [description]             Distill from the current session",
    "  /learn <name> --from <file>             Distill from a JSON/JSONL/text fixture",
    "  /learn <name> --session <id>            Distill from a stored session",
    "  Options: --description <text>  --keywords a,b  --user  --force",
  ].join("\n");
}

interface LearnArgs {
  name?: string;
  from?: string;
  sessionId?: string;
  description?: string;
  keywords: string[];
  scope: "project" | "user";
  overwrite: boolean;
  help: boolean;
  positional: string[];
}

function parseLearnArgs(args: string[]): LearnArgs {
  const parsed: LearnArgs = {
    keywords: [],
    scope: "project",
    overwrite: false,
    help: false,
    positional: [],
  };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--help" || arg === "-h") {
      parsed.help = true;
    } else if (arg === "--from" && args[i + 1]) {
      parsed.from = args[++i];
    } else if (arg === "--session" && args[i + 1]) {
      parsed.sessionId = args[++i];
    } else if ((arg === "--description" || arg === "-d") && args[i + 1]) {
      parsed.description = args[++i];
    } else if ((arg === "--keywords" || arg === "-k") && args[i + 1]) {
      parsed.keywords.push(args[++i]!);
    } else if (arg === "--user") {
      parsed.scope = "user";
    } else if (arg === "--project") {
      parsed.scope = "project";
    } else if (arg === "--force" || arg === "-f") {
      parsed.overwrite = true;
    } else if (!arg.startsWith("-")) {
      parsed.positional.push(arg);
    }
  }
  parsed.name = parsed.positional[0];
  if (!parsed.description && parsed.positional.length > 1) {
    parsed.description = parsed.positional.slice(1).join(" ");
  }
  return parsed;
}

export const learnCommand: SlashCommand = {
  name: "learn",
  description: "Distill a reusable skill from this session or a fixture",
  async execute(args, ctx) {
    const parsed = parseLearnArgs(args);
    if (parsed.help || !parsed.name) return usage();

    let messages: SkillSourceMessage[] | undefined;
    let sourceLabel: string | undefined;
    try {
      if (parsed.from) {
        const path = resolve(parsed.from);
        messages = await readSkillSource(path);
        sourceLabel = path;
      } else if (parsed.sessionId) {
        const store = ctx.getSessionStore?.();
        if (!store) return `No session store is available to load "${parsed.sessionId}".`;
        const session = await store.open(parsed.sessionId);
        if (!session) return `Session "${parsed.sessionId}" not found.`;
        messages = await session.messages();
        sourceLabel = `session ${parsed.sessionId}`;
      } else {
        const session = ctx.getSession?.();
        if (session) {
          messages = await session.messages();
          sourceLabel = `session ${session.id}`;
        }
      }
    } catch (err) {
      return `Could not read skill source: ${err instanceof Error ? err.message : String(err)}`;
    }

    if ((!messages || messages.length === 0) && parsed.description) {
      messages = [{ role: "user", content: parsed.description }];
    }

    try {
      const result = await distillSkill({
        name: parsed.name,
        description: parsed.description,
        keywords: parsed.keywords,
        messages,
        sourceLabel,
        scope: parsed.scope,
        cwd: process.cwd(),
        userHome: homedir(),
        overwrite: parsed.overwrite,
      });
      return [
        `Learned skill "${result.name}" -> ${result.path}`,
        `  description: ${result.description}`,
        `  keywords:    ${result.keywords.join(", ")}`,
        `  source:      ${parsed.scope}`,
      ].join("\n");
    } catch (err) {
      return `Could not learn skill: ${err instanceof Error ? err.message : String(err)}`;
    }
  },
};
