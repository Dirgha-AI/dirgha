import { describe, it, expect } from "vitest";
import { installNpmSkill } from "../install-npm.js";

/**
 * T-74: `install-npm` is the one place a package name reaches a
 * `shell: true` spawn on Windows. The regex is the boundary, so pin every
 * shell metacharacter here rather than only the obvious `;` and `$()`.
 *
 * These cases are rejected before `npm pack`, so the suite stays offline.
 */
describe("installNpmSkill - T-74 shell-metacharacter refusal", () => {
  it.each([
    "npm:foo && bar",
    "npm:foo || bar",
    "npm:foo | bar",
    "npm:foo > out",
    "npm:foo < in",
    "npm:foo`whoami`",
    "npm:foo\nbar",
    "npm:foo\rbar",
    "npm:foo\\bar",
    "npm:foo*",
    "npm:foo%PATH%",
    "npm:foo&bar",
    "npm:foo;bar",
    "npm:foo$(bar)",
    "npm:foo@1.0.0 --registry=https://evil",
  ])("refuses %j before spawning npm", async (spec) => {
    await expect(installNpmSkill(spec)).rejects.toThrow(/Invalid npm package spec/);
  });
});
