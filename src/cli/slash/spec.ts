/**
 * /spec — write a specification for a task before any code changes.
 *
 *   /spec <task>   queue a spec-first prompt for the task
 *   /spec          show usage
 *
 * The prompt asks the agent for goal, constraints and runnable acceptance
 * checks first, and to make no edits until the spec is presented.
 */

import type { SlashCommand } from "./types.js";

const USAGE = "Usage: /spec <task description>";

export const specCommand: SlashCommand = {
  name: "spec",
  description:
    "Write a specification for a task before implementing: /spec <task>",
  async execute(args, ctx) {
    const task = args.join(" ").trim();
    if (!task) return USAGE;
    const prompt = [
      "Write a specification before changing any code for this task:",
      task,
      "",
      "Cover: goal, constraints, out of scope, acceptance checks (runnable tests), and the files involved.",
      "Do not edit files yet; stop after presenting the spec for approval.",
    ].join("\n");
    if (ctx.submitPrompt) {
      ctx.submitPrompt(prompt);
      return `Spec request queued: ${task}`;
    }
    return prompt;
  },
};
