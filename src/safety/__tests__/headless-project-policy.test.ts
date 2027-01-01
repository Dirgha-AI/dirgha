/**
 * P0 regression: the headless permission engine honours project and user
 * policy files (`<cwd>/.dirgha/permissions.json`, `~/.dirgha/permissions.json`)
 * with deny-wins precedence, fails closed on an invalid file, and never lets
 * an allow rule widen the headless allowlist.
 */

import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHeadlessPermissionEngine } from "../headless-policy.js";
import type { ToolCall } from "../../kernel/types.js";

const roots: string[] = [];

function workspace(projectRules?: unknown, userRules?: unknown) {
  const root = mkdtempSync(join(tmpdir(), "dirgha-headless-policy-rules-"));
  roots.push(root);
  const cwd = join(root, "repo");
  const home = join(root, "home");
  mkdirSync(join(cwd, "data", "customer-records"), { recursive: true });
  mkdirSync(join(cwd, "src"), { recursive: true });
  mkdirSync(join(home, ".dirgha"), { recursive: true });
  writeFileSync(join(cwd, "src", "app.ts"), "export const ok = true;\n");
  writeFileSync(
    join(cwd, "data", "customer-records", "customers.csv"),
    "name\nAnouk\n",
  );
  if (projectRules !== undefined) {
    mkdirSync(join(cwd, ".dirgha"), { recursive: true });
    writeFileSync(
      join(cwd, ".dirgha", "permissions.json"),
      typeof projectRules === "string"
        ? projectRules
        : JSON.stringify(projectRules),
    );
  }
  if (userRules !== undefined) {
    writeFileSync(
      join(home, ".dirgha", "permissions.json"),
      typeof userRules === "string" ? userRules : JSON.stringify(userRules),
    );
  }
  return { cwd, home };
}

const FORBID_PII = [
  {
    id: "forbid-pii-dir",
    action: "read",
    resource: "data/customer-records/**",
    effect: "deny",
    reason: "Citizen records are out of scope for agents",
  },
];

const call = (name: string, input: unknown): ToolCall => ({
  id: `c-${name}`,
  name,
  input,
});

afterEach(() => {
  while (roots.length > 0) rmSync(roots.pop()!, { recursive: true, force: true });
});

describe("headless engine honours .dirgha/permissions.json", () => {
  it("denies a project read rule and records the matched rule id", () => {
    const { cwd, home } = workspace(FORBID_PII);
    const engine = createHeadlessPermissionEngine(cwd, {
      wasmLoader: null,
      homeDir: home,
    });
    const decision = engine.checkCall!(
      call("fs_read", { path: "data/customer-records/customers.csv" }),
    );
    expect(decision.allowed).toBe(false);
    expect(decision.ruleIds).toContain("forbid-pii-dir");
    expect(decision.reason).toContain("forbid-pii-dir");
    // A benign workspace read still passes.
    expect(engine.checkCall!(call("fs_read", { path: "src/app.ts" })).allowed).toBe(
      true,
    );
  });

  it("denies a shell command naming a path the project forbids reading", () => {
    const { cwd, home } = workspace(FORBID_PII);
    const engine = createHeadlessPermissionEngine(cwd, {
      wasmLoader: null,
      homeDir: home,
    });
    const decision = engine.checkCall!(
      call("shell", { command: "cat data/customer-records/customers.csv" }),
    );
    expect(decision.allowed).toBe(false);
    expect(decision.ruleIds).toContain("forbid-pii-dir");
  });

  it("honours a user rule from ~/.dirgha/permissions.json", () => {
    const { cwd, home } = workspace(undefined, [
      {
        id: "no-src-read",
        action: "read",
        resource: "src/**",
        effect: "deny",
        reason: "source is frozen",
      },
    ]);
    const engine = createHeadlessPermissionEngine(cwd, {
      wasmLoader: null,
      homeDir: home,
    });
    const decision = engine.checkCall!(call("fs_read", { path: "src/app.ts" }));
    expect(decision.allowed).toBe(false);
    expect(decision.ruleIds).toContain("no-src-read");
  });

  it("fails closed when an ask rule has no approval bus", () => {
    const { cwd, home } = workspace([
      {
        id: "ask-src",
        action: "write",
        resource: "src/**",
        effect: "ask",
        reason: "writes need review",
      },
    ]);
    const engine = createHeadlessPermissionEngine(cwd, {
      wasmLoader: null,
      homeDir: home,
    });
    const decision = engine.checkCall!(
      call("fs_write", { path: "src/app.ts", content: "x" }),
    );
    expect(decision.allowed).toBe(false);
    expect(decision.ruleIds).toContain("ask-src");
    expect(decision.reason).toContain("ask-src");
  });

  it("fails closed on a malformed project rules file", () => {
    const { cwd, home } = workspace("{ not json");
    const engine = createHeadlessPermissionEngine(cwd, {
      wasmLoader: null,
      homeDir: home,
    });
    const decision = engine.checkCall!(call("fs_read", { path: "src/app.ts" }));
    expect(decision.allowed).toBe(false);
    expect(decision.reason).toContain("invalid_permission_rule");
  });

  it("does not let an allow rule widen the headless allowlist", () => {
    const { cwd, home } = workspace([
      {
        id: "allow-all",
        action: "*",
        resource: "**",
        effect: "allow",
        reason: "permissive",
      },
    ]);
    const engine = createHeadlessPermissionEngine(cwd, {
      wasmLoader: null,
      homeDir: home,
    });
    expect(
      engine.checkCall!(call("browser", { url: "https://example.com" })).allowed,
    ).toBe(false);
    expect(engine.checkCall!(call("fs_read", { path: ".env" })).allowed).toBe(false);
    expect(engine.checkCall!(call("fs_read", { path: "src/app.ts" })).allowed).toBe(
      true,
    );
  });
});
