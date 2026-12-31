import { describe, expect, it } from "vitest";

import { loadRules, resolveRules, rulesMatchingPath } from "../rules.js";
import { MemoryProjectFs } from "./helpers.js";

function rule(id: string, globs: string, activation = "always"): string {
  return [
    "---",
    `id: ${id}`,
    `description: ${id} rule`,
    `globs: [${globs}]`,
    `activation: ${activation}`,
    "---",
    `Body of ${id}.`,
  ].join("\n");
}

describe("nested and subdirectory rules", () => {
  it("loads rules nested up to three directory levels and rejects deeper ones", async () => {
    const fs = new MemoryProjectFs()
      .seed(".dirgha/rules/root.md", rule("root-rule", "**"))
      .seed(
        ".dirgha/rules/frontend/ui/buttons/tokens.md",
        rule("deep-3", "src/ui/**"),
      )
      .seed(".dirgha/rules/a/b/c/d/too-deep.md", rule("deep-4", "src/**"));

    const loaded = await loadRules({ fs });
    expect(loaded.rules.map((r) => r.id)).toEqual(["deep-3", "root-rule"]);
    expect(loaded.issues).toEqual([
      {
        path: ".dirgha/rules/a/b/c/d/too-deep.md",
        message: "nesting is limited to 3 directory levels below .dirgha/rules",
      },
    ]);
  });

  it("scopes a subdirectory rule to files under its directory, with globs relative to it", async () => {
    const fs = new MemoryProjectFs()
      .seed(".dirgha/rules/root.md", rule("repo-wide", "**"))
      .seed(
        "packages/api/.dirgha/rules/handlers.md",
        rule("api-handlers", "src/**"),
      );

    const { rules } = await loadRules({ fs });
    expect(rules.find((r) => r.id === "api-handlers")?.directory).toBe(
      "packages/api",
    );
    expect(
      rulesMatchingPath(rules, "packages/api/src/x.ts").map((r) => r.id),
    ).toEqual(["api-handlers", "repo-wide"]);
    expect(
      rulesMatchingPath(rules, "packages/web/src/x.ts").map((r) => r.id),
    ).toEqual(["repo-wide"]);
    expect(
      resolveRules(rules, "packages/web/src/x.ts").map((r) => r.id),
    ).toEqual(["repo-wide"]);
  });
});
