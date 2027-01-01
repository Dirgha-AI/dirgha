/**
 * Compound-command shell analysis: exec rules match each subcommand, so a
 * chained command (`&&`, `;`, `|`, `$()`, backticks) cannot bypass a rule
 * that only matches a simple command.
 */

import { describe, expect, it } from "vitest";
import {
  evaluatePermissionRules,
  shellCommandSegments,
  type PermissionRule,
} from "../permission-rules.js";

const CWD = "/work/app";

const rules: PermissionRule[] = [
  {
    id: "exec-default",
    action: "exec",
    resource: "**",
    effect: "ask",
    reason: "shell execution requires approval",
    source: "builtin",
  },
  {
    id: "deny-rm",
    action: "exec",
    resource: "rm *",
    effect: "deny",
    reason: "rm is not allowed",
    source: "user",
  },
];

const check = (target: string) =>
  evaluatePermissionRules(rules, { tool: "shell", action: "exec", target }, { cwd: CWD });

describe("shellCommandSegments", () => {
  it("splits on &&, ||, ; and |", () => {
    expect(shellCommandSegments("echo ok && rm -rf build")).toEqual(["echo ok", "rm -rf build"]);
    expect(shellCommandSegments("a || b; c | d")).toEqual(["a", "b", "c", "d"]);
    expect(shellCommandSegments("echo ok & rm -rf build")).toEqual(["echo ok", "rm -rf build"]);
  });

  it("includes commands inside $() and backticks", () => {
    expect(shellCommandSegments("echo $(rm -rf build)")).toEqual([
      "rm -rf build",
      "echo $(rm -rf build)",
    ]);
    expect(shellCommandSegments("echo `rm -rf build`")).toEqual([
      "rm -rf build",
      "echo `rm -rf build`",
    ]);
    expect(shellCommandSegments("echo $(echo $(rm -rf build))")).toContain("rm -rf build");
  });

  it("keeps quoted text intact", () => {
    expect(shellCommandSegments('echo "a && b"')).toEqual(['echo "a && b"']);
  });
});

describe("compound-command exec rules", () => {
  it("denies a chained command when one subcommand matches a deny rule", () => {
    for (const command of [
      "echo ok && rm -rf build",
      "echo ok; rm -rf build",
      "ls | rm -rf build",
      "echo $(rm -rf build)",
      "echo `rm -rf build`",
    ]) {
      const decision = check(command);
      expect(decision.effect, command).toBe("deny");
      expect(decision.ruleIds, command).toContain("deny-rm");
    }
  });

  it("still allows an ordinary subcommand to reach the ask rule", () => {
    expect(check("echo hi").effect).toBe("ask");
    expect(check('echo "a && b"').effect).toBe("ask");
  });
});
