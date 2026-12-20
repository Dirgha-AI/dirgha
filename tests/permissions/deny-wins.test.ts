import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  BUILTIN_PERMISSION_RULES,
  evaluatePermissionRules,
  loadPermissionRules,
  normalizePermissionRule,
  type PermissionRule,
} from "../../src/safety/permission-rules.js";
import { createPolicyEngine } from "../../src/safety/policy.js";
import type { PermissionCheck } from "../../src/tools/permission.js";

const dirs: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "dirgha-deny-wins-"));
  dirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function rule(
  id: string,
  effect: PermissionRule["effect"],
  opts: Partial<PermissionRule> = {},
): PermissionRule {
  return normalizePermissionRule(
    {
      id,
      action: "write",
      resource: "**",
      effect,
      reason: `${id} reason`,
      ...opts,
    },
    opts.source ?? "user",
  );
}

const writeReq = (target = "src/a.ts"): PermissionCheck => ({
  tool: "fs_write",
  action: "write",
  target,
});

describe("deny-wins evaluation is order-independent", () => {
  it("deny beats allow in both orders", () => {
    const allow = rule("allow-all", "allow");
    const deny = rule("deny-all", "deny");
    for (const rules of [
      [allow, deny],
      [deny, allow],
    ]) {
      const d = evaluatePermissionRules(rules, writeReq(), { cwd: "/tmp/ws" });
      expect(d.allowed).toBe(false);
      expect(d.requiresApproval).toBe(false);
      expect(d.effect).toBe("deny");
      expect(d.ruleIds).toEqual(["deny-all"]);
    }
  });

  it("ask beats allow in both orders", () => {
    const allow = rule("allow-all", "allow");
    const ask = rule("ask-all", "ask");
    for (const rules of [
      [allow, ask],
      [ask, allow],
    ]) {
      const d = evaluatePermissionRules(rules, writeReq(), { cwd: "/tmp/ws" });
      expect(d.allowed).toBe(true);
      expect(d.requiresApproval).toBe(true);
      expect(d.effect).toBe("ask");
      expect(d.ruleIds).toEqual(["ask-all"]);
    }
  });

  it("deny beats ask and allow together", () => {
    const d = evaluatePermissionRules(
      [rule("allow-all", "allow"), rule("ask-all", "ask"), rule("deny-all", "deny")],
      writeReq(),
      { cwd: "/tmp/ws" },
    );
    expect(d.effect).toBe("deny");
    expect(d.allowed).toBe(false);
    expect(d.requiresApproval).toBe(false);
  });

  it("names all denying rule ids sorted deterministically", () => {
    const rules = [
      rule("z-deny", "deny"),
      rule("a-deny", "deny"),
      rule("m-ask", "ask"),
    ];
    const d = evaluatePermissionRules(rules, writeReq(), { cwd: "/tmp/ws" });
    expect(d.ruleIds).toEqual(["a-deny", "z-deny"]);
    expect(d.reason).toContain("a-deny");
    expect(d.reason).toContain("z-deny");
  });

  it("default-denies when no rule matches", () => {
    const d = evaluatePermissionRules(
      [rule("read-only", "allow", { action: "read" })],
      writeReq(),
      { cwd: "/tmp/ws" },
    );
    expect(d.allowed).toBe(false);
    expect(d.requiresApproval).toBe(false);
    expect(d.reason).toBe(
      "default-deny: unrecognized tool or action without explicit policy permit",
    );
  });
});

describe("source precedence only selects reason, never weakens effect", () => {
  it("higher priority/source picks the displayed reason for an allow", () => {
    const userAllow = rule("user-allow", "allow", {
      action: "read",
      resource: "docs/**",
      source: "user",
      reason: "user reason",
    });
    const builtinAllow = rule("builtin-allow", "allow", {
      action: "read",
      resource: "docs/**",
      source: "builtin",
      reason: "builtin reason",
    });
    const projectAllow = rule("project-allow", "allow", {
      action: "read",
      resource: "docs/**",
      source: "project",
      reason: "project reason",
    });
    const d = evaluatePermissionRules(
      [userAllow, projectAllow, builtinAllow],
      { tool: "fs_read", action: "read", target: "docs/a.md" },
      { cwd: "/tmp/ws" },
    );
    expect(d.effect).toBe("allow");
    expect(d.reason).toContain("builtin reason");
    // All matching ids still reported.
    expect(d.ruleIds).toEqual(["builtin-allow", "project-allow", "user-allow"]);
  });

  it("explicit priority selects reason", () => {
    const low = rule("low", "allow", {
      action: "read",
      source: "builtin",
      priority: 1,
      reason: "low",
    });
    const high = rule("high", "allow", {
      action: "read",
      source: "session",
      priority: 10,
      reason: "high",
    });
    const d = evaluatePermissionRules(
      [low, high],
      { tool: "fs_read", action: "read", target: "a.txt" },
      { cwd: "/tmp/ws" },
    );
    expect(d.reason).toContain("high");
  });
});

describe("builtin denies cannot be weakened by user/project/session rules", () => {
  const cwd = "/tmp/ws";

  it("write outside cwd remains denied despite wildcard allow/ask rules", () => {
    const rules: PermissionRule[] = [
      ...BUILTIN_PERMISSION_RULES,
      rule("user-allow-outside", "allow", {
        action: "write",
        resource: "../**",
        source: "user",
      }),
      rule("project-allow-outside", "allow", {
        action: "write",
        resource: "**",
        source: "project",
      }),
      rule("session-ask-outside", "ask", {
        action: "write",
        resource: "../**",
        source: "session",
      }),
    ];
    const d = evaluatePermissionRules(rules, writeReq("../outside.txt"), { cwd });
    expect(d.allowed).toBe(false);
    expect(d.requiresApproval).toBe(false);
    expect(d.ruleIds).toContain("write-outside-cwd");
  });

  it("audit-key path is denied even with a wildcard allow rule", () => {
    const rules = [
      rule("allow-everything", "allow", { action: "*", resource: "**", source: "session" }),
      ...BUILTIN_PERMISSION_RULES,
    ];
    for (const req of [
      { tool: "fs_read", action: "read" as const, target: "data/keys/lokahi_ed25519.key" },
      { tool: "shell", action: "exec" as const, target: "cat ./data/keys/lokahi_ed25519.key" },
    ]) {
      const d = evaluatePermissionRules(rules, req, { cwd });
      expect(d.allowed).toBe(false);
      expect(d.requiresApproval).toBe(false);
      expect(d.reason).toBe(
        "audit-credential-protected: Gateway signing keys are inaccessible to tool calls",
      );
    }
  });

  it("builtin ask cannot be downgraded to allow; it can be escalated to deny", () => {
    const inside = writeReq("src/a.ts");
    const allowOnly = [
      ...BUILTIN_PERMISSION_RULES,
      rule("user-allow", "allow", { source: "user" }),
    ];
    const d1 = evaluatePermissionRules(allowOnly, inside, { cwd });
    expect(d1.allowed).toBe(true);
    expect(d1.requiresApproval).toBe(true);

    const withDeny = [
      ...BUILTIN_PERMISSION_RULES,
      rule("user-allow", "allow", { source: "user" }),
      rule("project-deny-src", "deny", {
        resource: "src/**",
        source: "project",
      }),
    ];
    const d2 = evaluatePermissionRules(withDeny, inside, { cwd });
    expect(d2.allowed).toBe(false);
    expect(d2.requiresApproval).toBe(false);
  });

  it("project/user files are loaded additively and cannot weaken builtin deny", () => {
    const dir = tempDir();
    const loaded = loadPermissionRules({
      cwd: dir,
      extraRules: [
        { id: "user-allow-out", action: "write", resource: "../**", effect: "allow", reason: "nope" },
      ],
      extraSource: "user",
      extraOrigin: "test-user",
    });
    const d = evaluatePermissionRules(
      loaded.rules,
      { tool: "fs_write", action: "write", target: "../escape.txt" },
      { cwd: dir, errors: loaded.failClosed ? loaded.errors : undefined },
    );
    expect(d.allowed).toBe(false);
    expect(d.ruleIds).toContain("write-outside-cwd");
  });
});

describe("policy engine adapter is deny-wins", () => {
  it("allow-before-deny custom PolicyRule can no longer override a deny", () => {
    const cwd = tempDir();
    const engine = createPolicyEngine({
      cwd,
      rules: [
        {
          id: "custom-allow",
          applies: { actions: ["write"] },
          when: { pathMatches: "**" },
          effect: "allow",
          reason: "allow all writes",
        },
        {
          id: "custom-deny",
          applies: { actions: ["write"] },
          when: { pathMatches: "../**" },
          effect: "deny",
          reason: "no outside writes",
        },
      ],
    });
    const d = engine.evaluate({ tool: "fs_write", action: "write", target: "../outside.txt" });
    if (d.reason === "lokahi_gate_unavailable") return;
    expect(d.allowed).toBe(false);
    expect(d.requiresApproval).toBe(false);
    expect(d.reason).toContain("custom-deny");
  });
});
