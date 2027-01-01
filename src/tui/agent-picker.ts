/**
 * Agent picker + Shift+Tab cycle state for the TUI (parity T-13).
 *
 * The choices are the primary agents: the built-in `build` and `plan` plus
 * any project/user agent definition whose mode is `primary` or `all`.
 * Pure helpers so the picker and the cycle share one list.
 */

import {
  agentsForMode,
  type CustomAgentDefinition,
} from "../agents/definitions.js";

export interface AgentChoice {
  name: string;
  description: string;
  prompt: string;
  source: "builtin" | "custom";
}

/** The agents a user can switch to in the TUI, built-ins first. */
export function buildAgentChoices(
  customAgents: readonly CustomAgentDefinition[] = [],
): AgentChoice[] {
  const customNames = new Set(customAgents.map((a) => a.name.trim().toLowerCase()));
  return agentsForMode("primary", customAgents).map((profile) => ({
    name: profile.name,
    description: profile.description,
    prompt: profile.prompt,
    source: customNames.has(profile.name.trim().toLowerCase()) ? "custom" : "builtin",
  }));
}

/** The highlighted choice: the current agent, `build`, or the first row. */
export function activeAgentChoice(
  current: string | null,
  choices: readonly AgentChoice[],
): AgentChoice | undefined {
  if (choices.length === 0) return undefined;
  const wanted = (current ?? "build").trim().toLowerCase();
  return (
    choices.find((c) => c.name.toLowerCase() === wanted) ??
    choices.find((c) => c.name.toLowerCase() === "build") ??
    choices[0]
  );
}

/** Cycle the active agent through the choices (wraps both ways). */
export function cycleAgentChoice(
  current: string | null,
  choices: readonly AgentChoice[],
  delta = 1,
): string | null {
  if (choices.length === 0) return current;
  const active = activeAgentChoice(current, choices);
  const index = active ? choices.findIndex((c) => c.name === active.name) : 0;
  const next = choices[((index + delta) % choices.length + choices.length) % choices.length];
  return next.name;
}

/**
 * Extra system-prompt text for the selected agent. `build` is the default
 * and contributes nothing so the stock prompt stays unchanged.
 */
export function agentPromptFor(
  current: string | null,
  choices: readonly AgentChoice[],
): string | undefined {
  if (current === null) return undefined;
  const choice = activeAgentChoice(current, choices);
  if (!choice || choice.name.toLowerCase() === "build") return undefined;
  const prompt = choice.prompt.trim();
  return prompt.length > 0 ? prompt : undefined;
}
