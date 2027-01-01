/**
 * `dirgha prompt` — save named prompts and run them by name.
 *
 *   dirgha prompt save <name> <text...>   Save (or replace) a named prompt
 *   dirgha prompt list [--json]           List saved prompts
 *   dirgha prompt show <name>             Print a saved prompt
 *   dirgha prompt rm <name>               Remove a saved prompt
 *   dirgha prompt run <name> [args...]    Run the saved prompt through `dirgha ask`
 *
 * Stored at ~/.dirgha/prompts.json (mode 0600), one entry per name:
 *   { "review": { "text": "Review the current diff", "savedAt": "2027-01-01T…" } }
 */

import { mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { stdout, stderr } from "node:process";
import type { Subcommand } from "./index.js";
import { askSubcommand } from "./ask.js";

interface SavedPrompt {
  text: string;
  savedAt: string;
}

type PromptFile = Record<string, SavedPrompt>;

const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

export function promptStorePath(): string {
  return join(homedir(), ".dirgha", "prompts.json");
}

async function readPrompts(): Promise<PromptFile> {
  let raw: string;
  try {
    raw = await readFile(promptStorePath(), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw error;
  }
  const parsed: unknown = JSON.parse(raw);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
  return parsed as PromptFile;
}

async function writePrompts(prompts: PromptFile): Promise<void> {
  await mkdir(join(homedir(), ".dirgha"), { recursive: true, mode: 0o700 });
  await writeFile(promptStorePath(), `${JSON.stringify(prompts, null, 2)}\n`, { mode: 0o600 });
}

const PROMPT_USAGE = `usage: dirgha prompt <command>
  save <name> <text...>   Save (or replace) a named prompt
  list [--json]           List saved prompts
  show <name>             Print a saved prompt
  rm <name>               Remove a saved prompt
  run <name> [args...]    Run the saved prompt through \`dirgha ask\`
`;

export const promptSubcommand: Subcommand = {
  name: "prompt",
  aliases: ["prompts"],
  description: "Save named prompts and run them by name",
  async run(argv, ctx): Promise<number> {
    const [action = "list", ...rest] = argv;
    if (action === "--help" || action === "-h" || action === "help") {
      stdout.write(PROMPT_USAGE);
      return 0;
    }
    try {
      if (action === "save") {
        const [name, ...words] = rest;
        const text = words.join(" ").trim();
        if (!name || !NAME.test(name) || text.length === 0) {
          stderr.write("prompt save needs <name> <text...>; names are letters, digits, '.', '_' or '-'.\n");
          return 1;
        }
        const prompts = await readPrompts();
        prompts[name] = { text, savedAt: new Date().toISOString() };
        await writePrompts(prompts);
        stdout.write(`Saved prompt '${name}'.\n`);
        return 0;
      }
      if (action === "list") {
        const prompts = await readPrompts();
        const names = Object.keys(prompts).sort();
        if (rest.includes("--json")) {
          stdout.write(`${JSON.stringify(names.map((name) => ({ name, ...prompts[name] })), null, 2)}\n`);
          return 0;
        }
        if (names.length === 0) {
          stdout.write("No saved prompts yet. Save one with: dirgha prompt save <name> <text...>\n");
          return 0;
        }
        for (const name of names) {
          const preview = (prompts[name]?.text ?? "").replace(/\s+/g, " ").slice(0, 60);
          stdout.write(`${name.padEnd(24)} ${preview}\n`);
        }
        return 0;
      }
      const name = rest[0];
      if (!name) {
        stderr.write(`prompt ${action} needs a <name>.\n`);
        return 1;
      }
      const prompts = await readPrompts();
      const saved = prompts[name];
      if (!saved) {
        stderr.write(`No saved prompt named '${name}'. Try: dirgha prompt list\n`);
        return 1;
      }
      if (action === "show") {
        stdout.write(`${saved.text}\n`);
        return 0;
      }
      if (action === "rm") {
        delete prompts[name];
        await writePrompts(prompts);
        stdout.write(`Removed prompt '${name}'.\n`);
        return 0;
      }
      if (action === "run") {
        return askSubcommand.run([saved.text, ...rest.slice(1)], ctx);
      }
      stderr.write(`Unknown prompt command '${action}'.\\n\\n${PROMPT_USAGE}`);
      return 1;
    } catch (error) {
      stderr.write(`prompt: ${error instanceof Error ? error.message : String(error)}\n`);
      return 1;
    }
  },
};
