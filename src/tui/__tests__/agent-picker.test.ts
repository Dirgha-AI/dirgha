/**
 * Agent picker + Shift+Tab cycle (parity T-13).
 */

import { describe, expect, it } from "vitest";
import {
  activeAgentChoice,
  agentPromptFor,
  buildAgentChoices,
  cycleAgentChoice,
} from "../agent-picker.js";
import { KEYMAP_COMMANDS, KeymapEngine, resolveKeymap } from "../ink/input/keymap.js";
import type { CustomAgentDefinition } from "../../agents/definitions.js";

const reviewer: CustomAgentDefinition = {
  name: "reviewer",
  description: "Read-only review agent",
  tools: { allow: ["fs_read"], deny: [] },
  prompt: "You are the reviewer agent. Review the diff and report findings.",
  path: ".dirgha/agents/reviewer.md",
  source: "project",
  mode: "primary",
};

const hidden: CustomAgentDefinition = {
  name: "internal",
  description: "Hidden maintenance agent",
  tools: { allow: [], deny: [] },
  prompt: "hidden",
  path: ".dirgha/agents/internal.md",
  source: "project",
  hidden: true,
};

describe("buildAgentChoices", () => {
  it("lists the primary built-ins plus custom primary definitions", () => {
    const choices = buildAgentChoices([reviewer, hidden]);
    expect(choices.map((c) => c.name)).toEqual(["build", "plan", "reviewer"]);
    expect(choices.find((c) => c.name === "reviewer")?.source).toBe("custom");
    expect(choices.find((c) => c.name === "build")?.source).toBe("builtin");
  });

  it("always offers the built-in primary agents without custom definitions", () => {
    expect(buildAgentChoices().map((c) => c.name)).toEqual(["build", "plan"]);
  });
});

describe("activeAgentChoice and cycleAgentChoice", () => {
  const choices = buildAgentChoices([reviewer]);

  it("falls back to build when the active agent is null or unknown", () => {
    expect(activeAgentChoice(null, choices)?.name).toBe("build");
    expect(activeAgentChoice("ghost", choices)?.name).toBe("build");
    expect(activeAgentChoice(undefined, [])).toBeUndefined();
  });

  it("cycles forward and wraps back to the first agent", () => {
    expect(cycleAgentChoice(null, choices, 1)).toBe("plan");
    expect(cycleAgentChoice("plan", choices, 1)).toBe("reviewer");
    expect(cycleAgentChoice("reviewer", choices, 1)).toBe("build");
    expect(cycleAgentChoice("build", choices, -1)).toBe("reviewer");
  });

  it("keeps the current value when there is nothing to cycle", () => {
    expect(cycleAgentChoice("plan", [], 1)).toBe("plan");
  });
});

describe("agentPromptFor", () => {
  const choices = buildAgentChoices([reviewer]);

  it("adds nothing for the default build agent", () => {
    expect(agentPromptFor(null, choices)).toBeUndefined();
    expect(agentPromptFor("build", choices)).toBeUndefined();
  });

  it("returns the selected agent's prompt", () => {
    expect(agentPromptFor("plan", choices)).toContain("plan agent");
    expect(agentPromptFor("reviewer", choices)).toBe(reviewer.prompt);
  });
});

describe("agent picker keybinding", () => {
  it("declares a leader-a default for users who configure a leader key", () => {
    const specs = KEYMAP_COMMANDS.filter((c) => c.command === "agent.picker")
      .flatMap((c) => c.defaults.map((d) => d.spec));
    expect(specs).toContain("leader a");

    const engine = new KeymapEngine(
      resolveKeymap({ leader: "ctrl+x", bindings: [{ command: "agent.picker", key: "leader a" }] }),
    );
    const leader = engine.press(
      { input: "x", key: { ctrl: true, meta: false, shift: false } },
      ["insert", "global"],
    );
    expect(leader.consumed).toBe(true);
    expect(leader.pending).toBe(true);
    const second = engine.press({ input: "a", key: {} }, ["insert", "global"]);
    expect(second.command).toBe("agent.picker");
  });
});
