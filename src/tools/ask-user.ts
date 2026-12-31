/**
 * ask_user tool — ask the user a structured question and record the answer.
 *
 * The prompt is injectable (`ask`) so tests and embedders drive it; the
 * default asks on the terminal only when stdin is interactive. Every answer
 * is appended to a JSONL record (question, options, answer, time) so the
 * transcript can show what was asked and what the user chose.
 */

import { appendFile, mkdir } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { stdin, stdout } from "node:process";

import type { Tool, ToolContext } from "./registry.js";
import type { ToolResult } from "../kernel/types.js";

export type AskFn = (question: string, options: string[]) => Promise<string | null>;

export interface AskUserToolOptions {
  ask?: AskFn;
  /** Default `~/.dirgha/questions.jsonl`. */
  recordPath?: string;
}

export interface AskedAnswer {
  question: string;
  options: string[];
  answer: string;
  askedAt: string;
}

const DEFAULT_RECORD_PATH = join(homedir(), ".dirgha", "questions.jsonl");

async function askOnTerminal(
  question: string,
  options: string[],
): Promise<string | null> {
  if (!stdin.isTTY) return null;
  if (options.length > 0) {
    stdout.write(`${question}\n`);
    options.forEach((option, index) => stdout.write(`  ${index + 1}. ${option}\n`));
  }
  const rl = createInterface({ input: stdin, output: stdout });
  try {
    const raw = await new Promise<string | null>((resolve) => {
      rl.question("> ", (line) => resolve(line.trim()));
      rl.once("close", () => resolve(null));
    });
    if (raw === null || raw.length === 0) return raw;
    const picked = Number(raw);
    return Number.isInteger(picked) && picked >= 1 && picked <= options.length
      ? options[picked - 1]!
      : raw;
  } finally {
    rl.close();
  }
}

export function createAskUserTool(opts: AskUserToolOptions = {}): Tool {
  const ask = opts.ask ?? askOnTerminal;
  const recordPath = opts.recordPath ?? DEFAULT_RECORD_PATH;

  return {
    name: "ask_user",
    description:
      "Ask the user a question (with optional choices) and return their answer. Use when a decision belongs to the user rather than guessing.",
    inputSchema: {
      type: "object",
      properties: {
        question: { type: "string", description: "The question to ask." },
        options: {
          type: "array",
          items: { type: "string" },
          description: "Optional choices offered to the user.",
        },
      },
      required: ["question"],
    },
    async execute(
      rawInput: unknown,
      _ctx: ToolContext,
    ): Promise<ToolResult<AskedAnswer>> {
      const input = (rawInput ?? {}) as { question?: unknown; options?: unknown };
      const question = typeof input.question === "string" ? input.question.trim() : "";
      if (!question) {
        return { content: "ask_user requires a non-empty `question`.", isError: true };
      }
      const options = Array.isArray(input.options)
        ? input.options.filter((option): option is string => typeof option === "string")
        : [];

      let answer: string | null;
      try {
        answer = await ask(question, options);
      } catch (cause) {
        return {
          content: `Could not read an answer: ${cause instanceof Error ? cause.message : String(cause)}`,
          isError: true,
        };
      }
      if (answer === null) {
        return {
          content: "No answer was given (non-interactive session).",
          isError: true,
        };
      }

      const record: AskedAnswer = {
        question,
        options,
        answer,
        askedAt: new Date().toISOString(),
      };
      try {
        await mkdir(dirname(recordPath), { recursive: true });
        await appendFile(recordPath, `${JSON.stringify(record)}\n`, "utf8");
      } catch {
        // A failed record must not throw away the user's answer.
      }
      return {
        content: `The user answered: ${answer}`,
        data: record,
        isError: false,
      };
    },
  };
}
