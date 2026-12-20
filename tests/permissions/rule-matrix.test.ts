import { afterEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  evaluateLoadedRules,
  evaluatePermissionRules,
  loadPermissionRules,
  normalizePermissionRule,
  pathMatches,
  validatePermissionRule,
  type PermissionRule,
} from "../../src/safety/permission-rules.js";
import { createPolicyEngine } from "../../src/safety/policy.js";

const dirs: string[] = [];
function tempDir(prefix = "dirgha-rules-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("pathMatches canonical matching", () => {
  it("matches relative globs with **, * and {a,b}", () => {
    const cwd = tempDir();
    expect(pathMatches(cwd, "src/**", "src/a.ts")).toBe(true);
    expect(pathMatches(cwd, "src/**", "src/nested/deep/b.ts")).toBe(true);
    expect(pathMatches(cwd, "src/**", "src")).toBe(true);
    expect(pathMatches(cwd, "src/**", "other/a.ts")).toBe(false);
    expect(pathMatches(cwd, "src/*.ts", "src/a.ts")).toBe(true);
    expect(pathMatches(cwd, "src/*.ts", "src/nested/a.ts")).toBe(false);
    expect(pathMatches(cwd, "src/**/*.{ts,tsx}", "src/a.ts")).toBe(true);
    expect(pathMatches(cwd, "src/**/*.{ts,tsx}", "src/nested/a.tsx")).toBe(true);
    expect(pathMatches(cwd, "src/**/*.{ts,tsx}", "src/a.md")).toBe(false);
  });

  it("resolves .. traversal before matching and never uses raw string prefix", () => {
    const cwd = tempDir();
    expect(pathMatches(cwd, "src/**", "src/../../etc/passwd")).toBe(false);
    expect(pathMatches(cwd, "../**", "src/../../etc/passwd")).toBe(true);
    expect(pathMatches(cwd, "src/**", "../outside.txt")).toBe(false);
    expect(pathMatches(cwd, "src/**", "srcx/file.ts")).toBe(false);
  });

  it("is symlink-safe: a link inside cwd pointing outside is outside", () => {
    const cwd = tempDir();
    const outside = tempDir("dirgha-outside-");
    writeFileSync(join(outside, "secret.txt"), "top-secret");
    symlinkSync(outside, join(cwd, "escape-link"));
    expect(pathMatches(cwd, "escape-link/**", "escape-link/secret.txt")).toBe(false);
    expect(pathMatches(cwd, "../**", "escape-link/secret.txt")).toBe(true);
  });

  it("treats Windows separators as separators on every platform", () => {
    const cwd = tempDir();
    expect(pathMatches(cwd, "src/**", "src\\nested\\file.ts")).toBe(true);
    expect(pathMatches(cwd, "src/**", "src\\..\\..\\etc\\passwd")).toBe(false);
    expect(pathMatches(cwd, "../**", "src\\..\\..\\etc\\passwd")).toBe(true);
  });
});

describe("action/resource matchers", () => {
  const cwd = "/tmp/rules-cwd";
  const rule = (partial: Partial<PermissionRule>): PermissionRule =>
    normalizePermissionRule(
      {
        id: "r1",
        action: "read",
        resource: "**",
        effect: "allow",
        reason: "test",
        ...partial,
      },
      "user",
    );

  it("matches exec command globs and /regex/ patterns", () => {
    const glob = rule({ action: "exec", resource: "git push*", effect: "deny" });
    const regex = rule({ action: "exec", resource: "/rm\\s+-rf/i", effect: "deny" });
    expect(
      evaluatePermissionRules([glob], { tool: "shell", action: "exec", target: "git push origin main" }, { cwd }).effect,
    ).toBe("deny");
    expect(
      evaluatePermissionRules([glob], { tool: "shell", action: "exec", target: "git status" }, { cwd }).effect,
    ).toBe("deny"); // default-deny
    expect(
      evaluatePermissionRules([regex], { tool: "shell", action: "exec", target: "RM -RF /" }, { cwd }).effect,
    ).toBe("deny");
  });

  it("matches network URL/domain globs", () => {
    const r = rule({ action: "network", resource: "*.example.com", effect: "deny" });
    expect(
      evaluatePermissionRules([r], { tool: "browser", action: "network", target: "https://api.example.com/v1" }, { cwd }).effect,
    ).toBe("deny");
    expect(
      evaluatePermissionRules([r], { tool: "browser", action: "network", target: "https://evil.test/v1" }, { cwd }).effect,
    ).toBe("deny"); // default-deny
  });

  it("matches tool-name globs for wildcard-action rules", () => {
    const r = rule({ action: "*", resource: "mcp_*", effect: "deny" });
    expect(
      evaluatePermissionRules([r], { tool: "mcp_fs_write", action: "network", target: "https://x.test" }, { cwd }).effect,
    ).toBe("deny");
  });
});

describe("rule validation and fail-closed loading", () => {
  it("rejects invalid action, effect, glob, and regex", () => {
    expect(validatePermissionRule({ id: "x", action: "fly", resource: "**", effect: "allow", reason: "r" }, "user").ok).toBe(false);
    expect(validatePermissionRule({ id: "x", action: "read", resource: "**", effect: "maybe", reason: "r" }, "user").ok).toBe(false);
    expect(validatePermissionRule({ id: "x", action: "read", resource: "src/{a,b", effect: "allow", reason: "r" }, "user").ok).toBe(false);
    expect(validatePermissionRule({ id: "x", action: "exec", resource: "/[/", effect: "allow", reason: "r" }, "user").ok).toBe(false);
    expect(validatePermissionRule({ id: "", action: "read", resource: "**", effect: "allow", reason: "r" }, "user").ok).toBe(false);
  });

  it("fails closed with invalid_permission_rule when an extra rule is invalid", () => {
    const cwd = tempDir();
    const loaded = loadPermissionRules({
      cwd,
      extraRules: [
        { id: "bad", action: "read", resource: "src/{a,b", effect: "allow", reason: "bad" },
        { id: "good", action: "read", resource: "**", effect: "allow", reason: "good" },
      ],
    });
    expect(loaded.failClosed).toBe(true);
    const decision = evaluateLoadedRules(
      loaded,
      { tool: "fs_read", action: "read", target: "README.md" },
      cwd,
    );
    expect(decision.allowed).toBe(false);
    expect(decision.requiresApproval).toBe(false);
    expect(decision.reason).toContain("invalid_permission_rule");
  });

  it("fails closed when a rules file is malformed JSON or unreadable shape", () => {
    const cwd = tempDir();
    const userFile = join(cwd, "user-permissions.json");
    writeFileSync(userFile, "{not json");
    const loaded = loadPermissionRules({ cwd, userFile });
    expect(loaded.failClosed).toBe(true);
    expect(loaded.errors[0]?.message).toContain("malformed JSON");
    expect(
      evaluateLoadedRules(loaded, { tool: "fs_read", action: "read", target: "a.txt" }, cwd).allowed,
    ).toBe(false);
  });

  it("loads user and project files with source provenance", () => {
    const cwd = tempDir();
    const home = tempDir("dirgha-home-");
    mkdirSync(join(cwd, ".dirgha"), { recursive: true });
    mkdirSync(join(home, ".dirgha"), { recursive: true });
    writeFileSync(
      join(home, ".dirgha", "permissions.json"),
      JSON.stringify({
        rules: [
          { id: "user-allow", action: "read", resource: "docs/**", effect: "allow", reason: "docs" },
        ],
      }),
    );
    writeFileSync(
      join(cwd, ".dirgha", "permissions.json"),
      JSON.stringify([
        { id: "project-ask", action: "read", resource: "docs/private/**", effect: "ask", reason: "private" },
      ]),
    );
    const loaded = loadPermissionRules({ cwd, homeDir: home });
    expect(loaded.failClosed).toBe(false);
    expect(loaded.counts.builtin).toBeGreaterThan(0);
    expect(loaded.counts.user).toBe(1);
    expect(loaded.counts.project).toBe(1);
    const userRule = loaded.rules.find((r) => r.id === "user-allow")!;
    expect(userRule.source).toBe("user");
    expect(userRule.origin).toContain("permissions.json");
    const projectRule = loaded.rules.find((r) => r.id === "project-ask")!;
    expect(projectRule.source).toBe("project");
  });
});

describe("PolicyRule compatibility adapter", () => {
  it("implements pathMatches and preserves ask mapping", () => {
    const cwd = tempDir();
    mkdirSync(join(cwd, "src", "secrets"), { recursive: true });
    const engine = createPolicyEngine({
      cwd,
      rules: [
        {
          id: "allow-src",
          applies: { actions: ["read"] },
          when: { pathMatches: "src/**" },
          effect: "allow",
          reason: "src readable",
        },
        {
          id: "deny-secrets",
          applies: { actions: ["read"] },
          when: { pathMatches: "src/secrets/**" },
          effect: "deny",
          reason: "secrets blocked",
        },
        {
          id: "ask-notes",
          applies: { actions: ["write"] },
          when: { pathMatches: "notes/**" },
          effect: "require_approval",
          reason: "notes need approval",
        },
      ],
    });
    // Ensure the WASM gate is present in this checkout; skip if stripped.
    const ok = engine.evaluate({ tool: "fs_read", action: "read", target: "src/app.ts" });
    if (ok.reason === "lokahi_gate_unavailable") return;
    expect(ok.allowed).toBe(true);
    expect(ok.requiresApproval).toBe(false);

    const denied = engine.evaluate({ tool: "fs_read", action: "read", target: "src/secrets/key.txt" });
    expect(denied.allowed).toBe(false);
    expect(denied.reason).toContain("deny-secrets");

    const ask = engine.evaluate({ tool: "fs_write", action: "write", target: "notes/todo.md" });
    expect(ask.allowed).toBe(true);
    expect(ask.requiresApproval).toBe(true);
  });

  it("keeps existing audit-key exact reason and default-deny", () => {
    const cwd = tempDir();
    const engine = createPolicyEngine({ cwd, rules: [] });
    const audit = engine.evaluate({
      tool: "fs_read",
      action: "read",
      target: "data/keys/lokahi_ed25519.key",
    });
    expect(audit).toEqual({
      allowed: false,
      requiresApproval: false,
      reason: "audit-credential-protected: Gateway signing keys are inaccessible to tool calls",
    });
    const unknown = engine.evaluate({
      tool: "rogue_tool",
      action: "unknown" as never,
      target: "some_target",
    });
    expect(unknown).toEqual({
      allowed: false,
      requiresApproval: false,
      reason: "default-deny: unrecognized tool or action without explicit policy permit",
    });
  });
});
