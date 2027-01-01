import { describe, expect, it } from "vitest";
import { evaluatePermissionRules, validatePermissionRule } from "../permission-rules.js";

describe("permission rule expiry", () => {
  const check = { tool: "exec", action: "read" as const, target: "" };

  it("drops an expired rule from evaluation", () => {
    const validated = validatePermissionRule(
      {
        id: "expired-allow",
        action: "*",
        resource: "exec",
        effect: "allow",
        reason: "expired test rule",
        expiresAt: "2000-01-01T00:00:00.000Z",
      },
      "project",
      "test",
    );
    expect(validated.ok).toBe(true);
    if (!validated.ok) return;
    const decision = evaluatePermissionRules([validated.rule], check, { cwd: process.cwd() });
    expect(decision.effect).toBe("deny");
  });

  it("still matches a non-expired rule", () => {
    const validated = validatePermissionRule(
      {
        id: "active-allow",
        action: "*",
        resource: "exec",
        effect: "allow",
        reason: "active test rule",
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
      },
      "project",
      "test",
    );
    expect(validated.ok).toBe(true);
    if (!validated.ok) return;
    const decision = evaluatePermissionRules([validated.rule], check, { cwd: process.cwd() });
    expect(decision.effect).toBe("allow");
  });

  it("rejects an unparseable expiresAt", () => {
    const validated = validatePermissionRule(
      {
        id: "bad-expiry",
        action: "*",
        resource: "exec",
        effect: "allow",
        reason: "bad expiry",
        expiresAt: "not-a-date",
      },
      "project",
      "test",
    );
    expect(validated.ok).toBe(false);
  });
});
