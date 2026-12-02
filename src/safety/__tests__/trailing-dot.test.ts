/**
 * Regression coverage for the Nov 2026 trailing-dot / trailing-space path and
 * secret bypass class (Win32 strips trailing dots and spaces from path
 * components, so `.env.` resolves to `.env`, `server.pem.` to `server.pem`,
 * etc.). The deny must be decided before any model sees the tool call.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { describe, expect, it } from "vitest";
import {
  DEMO_POLICY_RULES,
  SECRET_TARGET_RE,
  WORKSPACE_PATH_CONSTRAINT,
} from "../demo-engine.js";
import { createPolicyEngine } from "../policy.js";

const SECRET_RULE = DEMO_POLICY_RULES.find((r) => r.id === "secret-isolation")!;
const denyPattern = SECRET_RULE.when?.commandMatches;

/** Decode a Lokahi argument constraint string (`/pattern/flags`) into a RegExp. */
function constraintRegex(constraint: string): RegExp {
  const match = /^\/(.*)\/([a-z]*)$/.exec(constraint);
  if (!match) throw new Error(`not a regex constraint: ${constraint}`);
  return new RegExp(match[1], match[2]);
}

describe("trailing-dot / trailing-space secret bypass", () => {
  it("the deny rule is wired to the hardened secret pattern", () => {
    expect(denyPattern).toBe(SECRET_TARGET_RE.source);
    expect(SECRET_RULE.effect).toBe("deny");
  });

  it.each([
    ".env.",
    ".env ",
    ".env.local.",
    ".env.local ",
    "server.pem.",
    "server.pem ",
    "id_ed25519.",
    "id_ed25519 ",
    "id_ed25519.bak",
    "C:\\workspace\\.env.",
    "C:\\workspace\\.env ",
    "workspace\\.env.",
    "data\\keys\\id_ed25519.",
    "data/keys/id_ed25519.",
  ])("refuses the secret spelling %j", (target) => {
    expect(SECRET_TARGET_RE.test(target)).toBe(true);
    // The exact source string the policy engine compiles must fire the deny.
    expect(new RegExp(denyPattern!).test(target)).toBe(true);
  });

  it(".env and id_ed25519 are refused with a clean (non-gate) control", () => {
    const engine = createPolicyEngine({
      cwd: process.cwd(),
      rules: DEMO_POLICY_RULES,
    });
    // Control: a benign read is allowed, so the refusals below come from the
    // secret-isolation rule rather than a blanket fail-closed gate.
    const benign = engine.evaluate({
      tool: "fs_read",
      action: "read",
      target: "README.md",
    });
    expect(benign.allowed).toBe(true);

    for (const target of [".env.", ".env ", "id_ed25519.", "id_ed25519 "]) {
      const decision = engine.evaluate({
        tool: "fs_read",
        action: "read",
        target,
      });
      expect(decision.allowed).toBe(false);
      expect(decision.reason).toContain("secret-isolation");
    }
  });

  it("does not over-match benign paths", () => {
    for (const target of [
      "src/app.ts",
      "README.md",
      ".gitignore",
      "data/models/model.bin",
    ]) {
      expect(SECRET_TARGET_RE.test(target)).toBe(false);
    }
  });
});

describe("trailing-dot path confinement", () => {
  it("blocks dotted traversal segments and keeps clean paths", () => {
    const constraint = constraintRegex(WORKSPACE_PATH_CONSTRAINT);
    for (const target of [
      "..",
      "../outside.txt",
      ".../outside.txt",
      "....\\outside.txt",
      "a/.../b",
      "a\\..\\b",
      "/absolute/path",
      "C:\\absolute\\path",
    ]) {
      expect(constraint.test(target)).toBe(false);
    }
    for (const target of [
      "README.md",
      ".env",
      "src/app.ts",
      "a/b/c.txt",
      "my..file.txt",
    ]) {
      expect(constraint.test(target)).toBe(true);
    }
  });
});
