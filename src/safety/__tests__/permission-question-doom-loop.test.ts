/**
 * R-13: the `question` and `doom_loop` permission actions.
 *
 * `question` gates the `ask_user` tool (allowed by default, deniable per
 * agent or config) and `doom_loop` gates a repeated identical action, which
 * asks by default.
 */

import { describe, expect, it } from "vitest";
import {
  BUILTIN_PERMISSION_RULES,
  PERMISSION_ACTIONS,
  evaluatePermissionRules,
  validatePermissionRule,
} from "../permission-rules.js";
import { actionForTool } from "../permission-modes.js";
import { parseAgentDefinition } from "../../agents/definitions.js";

const cwd = process.cwd();

describe("question and doom_loop permission actions", () => {
  it("is part of the canonical action list", () => {
    expect(PERMISSION_ACTIONS).toContain("question");
    expect(PERMISSION_ACTIONS).toContain("doom_loop");
  });

  it("allows ask_user by default", () => {
    const decision = evaluatePermissionRules(
      BUILTIN_PERMISSION_RULES,
      { tool: "ask_user", action: "question", target: "which file should I open?" },
      { cwd },
    );
    expect(decision.effect).toBe("allow");
  });

  it("lets a user rule deny question", () => {
    const validated = validatePermissionRule(
      {
        id: "no-questions",
        action: "question",
        resource: "**",
        effect: "deny",
        reason: "this project does not allow agent questions",
      },
      "project",
      "test",
    );
    expect(validated.ok).toBe(true);
    if (!validated.ok) return;
    const decision = evaluatePermissionRules(
      [...BUILTIN_PERMISSION_RULES, validated.rule],
      { tool: "ask_user", action: "question", target: "**" },
      { cwd },
    );
    expect(decision.effect).toBe("deny");
  });

  it("asks on a doom_loop by default and a deny still wins", () => {
    const ask = evaluatePermissionRules(
      BUILTIN_PERMISSION_RULES,
      { tool: "shell", action: "doom_loop", target: "shell" },
      { cwd },
    );
    expect(ask.effect).toBe("ask");

    // ask is the floor: a session allow cannot relax it, a deny can stop it.
    const allowValidated = validatePermissionRule(
      {
        id: "loops-ok",
        action: "doom_loop",
        resource: "**",
        effect: "allow",
        reason: "the repeated command is the intended loop",
      },
      "session",
      "test",
    );
    expect(allowValidated.ok).toBe(true);
    if (!allowValidated.ok) return;
    expect(
      evaluatePermissionRules(
        [...BUILTIN_PERMISSION_RULES, allowValidated.rule],
        { tool: "shell", action: "doom_loop", target: "shell" },
        { cwd },
      ).effect,
    ).toBe("ask");

    const denyValidated = validatePermissionRule(
      {
        id: "no-loops",
        action: "doom_loop",
        resource: "**",
        effect: "deny",
        reason: "repeated actions are never allowed in this session",
      },
      "session",
      "test",
    );
    expect(denyValidated.ok).toBe(true);
    if (!denyValidated.ok) return;
    expect(
      evaluatePermissionRules(
        [...BUILTIN_PERMISSION_RULES, denyValidated.rule],
        { tool: "shell", action: "doom_loop", target: "shell" },
        { cwd },
      ).effect,
    ).toBe("deny");
  });

  it("routes the ask_user tool to the question action", () => {
    expect(actionForTool("ask_user")).toBe("question");
    expect(actionForTool("fs_read")).toBe("read");
  });

  it("accepts a per-agent question decision in an agent definition", () => {
    const definition = parseAgentDefinition(
      [
        "---",
        "name: quiet",
        "description: Asks nothing",
        "tools: [fs_read]",
        "permissions:",
        "  question: deny",
        "  doom_loop: ask",
        "---",
        "Review silently.",
      ].join("\n"),
      "/repo/.dirgha/agents/quiet.md",
      "project",
      ["fs_read"],
    );
    expect(definition.permissions).toEqual({ question: "deny", doom_loop: "ask" });
  });
});
