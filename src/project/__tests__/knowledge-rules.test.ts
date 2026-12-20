import { describe, expect, it } from "vitest";
import {
  cardsForPath,
  loadKnowledgeCards,
  parseKnowledgeCard,
  renderKnowledgeContext,
  searchKnowledgeCards,
} from "../knowledge-cards.js";
import {
  loadRules,
  parseRule,
  renderRulesContext,
  resolveRules,
  rulesMatchingPath,
} from "../rules.js";
import { matchesGlob, normalizeRepoPath } from "../glob.js";
import { MemoryProjectFs } from "./helpers.js";

function validCard(overrides: Partial<Record<string, string>> = {}): string {
  const fields: Record<string, string> = {
    id: "auth-flow",
    scope: "src/auth/**",
    tags: "[auth, security]",
    updated: "2026-12-20",
    source: "docs/adr/001-auth.md",
    ...overrides,
  };
  return [
    "---",
    `id: ${fields.id}`,
    `scope: ${fields.scope}`,
    `tags: ${fields.tags}`,
    `updated: ${fields.updated}`,
    `source: ${fields.source}`,
    "---",
    "Auth uses signed short-lived tokens.",
  ].join("\n");
}

describe("knowledge cards", () => {
  it("validates required frontmatter and body", () => {
    const good = parseKnowledgeCard("card.md", validCard());
    expect(good.issues).toEqual([]);
    expect(good.card).toMatchObject({
      id: "auth-flow",
      scope: ["src/auth/**"],
      tags: ["auth", "security"],
      updated: "2026-12-20",
      source: "docs/adr/001-auth.md",
    });

    const missing = parseKnowledgeCard(
      "bad.md",
      ["---", "id: Bad Id", "updated: nope", "---", ""].join("\n"),
    );
    expect(missing.card).toBeUndefined();
    expect(missing.issues).toEqual(
      expect.arrayContaining([
        "id must match [A-Za-z0-9][A-Za-z0-9._-]*",
        "scope is required",
        "tags is required",
        "updated must be an ISO date (YYYY-MM-DD)",
        "source is required",
        "body is required",
      ]),
    );

    const noFrontmatter = parseKnowledgeCard("plain.md", "# Just a heading");
    expect(noFrontmatter.issues).toEqual(["missing frontmatter block"]);
  });

  it("loads cards from .dirgha/knowledge, reports issues, rejects duplicates", async () => {
    const fs = new MemoryProjectFs()
      .seed(".dirgha/knowledge/auth.md", validCard())
      .seed(
        ".dirgha/knowledge/global.md",
        [
          "---",
          "id: global-rule",
          "scope:",
          "  - '**'",
          "tags: [global]",
          "updated: 2026-12-19",
          "source: team",
          "---",
          "Applies everywhere.",
        ].join("\n"),
      )
      .seed(".dirgha/knowledge/dup.md", validCard({ tags: "[dup]" }))
      .seed(".dirgha/knowledge/broken.md", validCard({ id: "broken", updated: "x" }));

    const loaded = await loadKnowledgeCards({ fs });
    expect(loaded.cards.map((c) => c.id)).toEqual(["auth-flow", "global-rule"]);
    expect(loaded.issues.map((i) => i.path)).toEqual([
      ".dirgha/knowledge/broken.md",
      ".dirgha/knowledge/dup.md",
    ]);
    expect(loaded.issues.some((i) => i.message.includes("duplicate id"))).toBe(true);
  });

  it("searches cards and attaches them by path scope", async () => {
    const fs = new MemoryProjectFs()
      .seed(".dirgha/knowledge/auth.md", validCard())
      .seed(
        ".dirgha/knowledge/global.md",
        [
          "---",
          "id: global-rule",
          "scope: ['**']",
          "tags: []",
          "updated: 2026-12-19",
          "source: team",
          "---",
          "Applies everywhere.",
        ].join("\n"),
      );
    const { cards } = await loadKnowledgeCards({ fs });

    expect(searchKnowledgeCards(cards, "tokens auth").map((c) => c.id)).toEqual([
      "auth-flow",
    ]);
    expect(searchKnowledgeCards(cards, "global").map((c) => c.id)).toEqual([
      "global-rule",
    ]);
    expect(searchKnowledgeCards(cards, "absent-term")).toEqual([]);

    expect(cardsForPath(cards, "src/auth/login.ts").map((c) => c.id)).toEqual([
      "auth-flow",
      "global-rule",
    ]);
    expect(cardsForPath(cards, "./src/ui/page.ts").map((c) => c.id)).toEqual([
      "global-rule",
    ]);

    const context = renderKnowledgeContext(cardsForPath(cards, "src/auth/login.ts"));
    expect(context).toContain("<knowledge_cards>");
    expect(context).toContain("### auth-flow");
    expect(context).toContain("Auth uses signed short-lived tokens.");
    expect(renderKnowledgeContext([])).toBe("");
  });
});

describe("scoped rules", () => {
  it("validates activation mode, globs, and body", () => {
    const good = parseRule(
      "rule.md",
      [
        "---",
        "id: no-any",
        "description: Avoid any types",
        "globs: [src/**/*.ts, test/**/*.ts]",
        "activation: always",
        "---",
        "Do not introduce `any`.",
      ].join("\n"),
    );
    expect(good.issues).toEqual([]);
    expect(good.rule?.activation).toBe("always");

    const bad = parseRule(
      "bad.md",
      [
        "---",
        "id: bad id",
        "description:",
        "globs: []",
        "activation: sometimes",
        "---",
      ].join("\n"),
    );
    expect(bad.rule).toBeUndefined();
    expect(bad.issues).toEqual(
      expect.arrayContaining([
        "id must match [A-Za-z0-9][A-Za-z0-9._-]*",
        "description is required",
        "globs must list at least one path glob",
        "activation must be one of: always, manual, model-decided",
        "body is required",
      ]),
    );
  });

  it("loads rules and rejects duplicate ids", async () => {
    const fs = new MemoryProjectFs()
      .seed(
        ".dirgha/rules/ts.md",
        [
          "---",
          "id: ts-only",
          "description: TS rule",
          "globs:",
          "  - src/**/*.ts",
          "activation: always",
          "---",
          "Use strict types.",
        ].join("\n"),
      )
      .seed(
        ".dirgha/rules/dup.md",
        [
          "---",
          "id: ts-only",
          "description: Duplicate",
          "globs: ['**']",
          "activation: manual",
          "---",
          "Duplicate body.",
        ].join("\n"),
      );
    const loaded = await loadRules({ fs });
    expect(loaded.rules.map((r) => r.id)).toEqual(["ts-only"]);
    expect(loaded.issues).toHaveLength(1);
    expect(loaded.issues[0].message).toContain("duplicate id");
  });

  it("resolves glob scoping and activation modes", () => {
    const fs = new MemoryProjectFs()
      .seed(
        ".dirgha/rules/always.md",
        [
          "---",
          "id: ts-always",
          "description: Always",
          "globs: [src/**/*.ts]",
          "activation: always",
          "---",
          "Always rule.",
        ].join("\n"),
      )
      .seed(
        ".dirgha/rules/manual.md",
        [
          "---",
          "id: deploy-manual",
          "description: Manual",
          "globs: [src/deploy/**]",
          "activation: manual",
          "---",
          "Manual rule.",
        ].join("\n"),
      )
      .seed(
        ".dirgha/rules/model.md",
        [
          "---",
          "id: tests-model",
          "description: Model decided",
          "globs: ['**/*.test.ts']",
          "activation: model-decided",
          "---",
          "Model rule.",
        ].join("\n"),
      );

    return loadRules({ fs }).then(({ rules }) => {
      expect(rulesMatchingPath(rules, "src/deploy/x.ts").map((r) => r.id)).toEqual([
        "deploy-manual",
        "ts-always",
      ]);
      expect(resolveRules(rules, "src/app.ts").map((r) => r.id)).toEqual([
        "ts-always",
      ]);
      expect(
        resolveRules(rules, "src/deploy/x.ts").map((r) => r.id),
      ).toEqual(["ts-always"]);
      expect(
        resolveRules(rules, "src/deploy/x.ts", { includeManual: true }).map(
          (r) => r.id,
        ),
      ).toEqual(["deploy-manual", "ts-always"]);
      expect(
        resolveRules(rules, "src/deploy/x.ts", { manualIds: ["deploy-manual"] }).map(
          (r) => r.id,
        ),
      ).toEqual(["deploy-manual", "ts-always"]);

      expect(resolveRules(rules, "src/a.test.ts").map((r) => r.id)).toEqual([
        "ts-always",
      ]);
      expect(
        resolveRules(rules, "src/a.test.ts", { includeModelDecided: true }).map(
          (r) => r.id,
        ),
      ).toEqual(["tests-model", "ts-always"]);
      expect(
        resolveRules(rules, "src/a.test.ts", {
          modelDecidedIds: ["tests-model"],
        }).map((r) => r.id),
      ).toEqual(["tests-model", "ts-always"]);

      const context = renderRulesContext(
        resolveRules(rules, "src/deploy/x.ts", { includeManual: true }),
      );
      expect(context).toContain("<scoped_rules>");
      expect(context).toContain("### deploy-manual (manual)");
      expect(renderRulesContext([])).toBe("");
    });
  });
});

describe("glob matching", () => {
  it("handles **, *, ?, braces, and path normalization", () => {
    expect(normalizeRepoPath("./src//a.ts")).toBe("src/a.ts");
    expect(matchesGlob("src/a.ts", "src/**")).toBe(true);
    expect(matchesGlob("src/a/b.ts", "src/**")).toBe(true);
    expect(matchesGlob("srcx/a.ts", "src/**")).toBe(false);
    expect(matchesGlob("src/a.ts", "src/**/*.ts")).toBe(true);
    expect(matchesGlob("src/x/y/a.ts", "src/**/*.ts")).toBe(true);
    expect(matchesGlob("a.ts", "**/*.ts")).toBe(true);
    expect(matchesGlob("docs/readme.md", "*.md")).toBe(false);
    expect(matchesGlob("readme.md", "*.md")).toBe(true);
    expect(matchesGlob("src/a1.ts", "src/a?.ts")).toBe(true);
    expect(matchesGlob("test/x.ts", "{src,test}/**/*.ts")).toBe(true);
    expect(matchesGlob("docs/x.ts", "{src,test}/**/*.ts")).toBe(false);
  });
});
