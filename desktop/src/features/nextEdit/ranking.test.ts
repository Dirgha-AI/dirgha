import { describe, expect, it } from "vitest";

import {
  extractIdentifiers,
  pairedFileBonus,
  rankNextEditCandidates,
} from "./ranking";
import type { NextEditRequest, RecentEdit } from "./types";

function request(
  overrides: Partial<NextEditRequest> = {},
): NextEditRequest {
  return {
    recentEdits: [],
    cursor: { path: "src/main.ts", line: 1, column: 1 },
    candidates: [],
    ...overrides,
  };
}

describe("next-edit ranking", () => {
  it("extracts identifiers deterministically without keywords", () => {
    expect(
      extractIdentifiers("const total = count + value; return total;"),
    ).toEqual(["count", "total", "value"]);
    expect(
      extractIdentifiers("import { beta, alpha } from './module';"),
    ).toEqual(["alpha", "beta", "module"]);
  });

  it("is deterministic regardless of candidate input order", () => {
    const recentEdits: RecentEdit[] = [
      {
        path: "src/date.ts",
        hunks: [
          {
            oldText: "export function oldName() {}",
            newText: "export function newName() {}",
            startLine: 1,
            endLine: 1,
          },
        ],
      },
    ];
    const candidates = [
      { path: "src/b.ts", line: 4, column: 1, lineText: "return oldName();" },
      { path: "src/a.ts", line: 4, column: 1, lineText: "return oldName();" },
      { path: "src/a.ts", line: 2, column: 1, lineText: "const x = oldName();" },
    ];
    const first = rankNextEditCandidates(
      request({ recentEdits, candidates }),
    );
    const second = rankNextEditCandidates(
      request({
        recentEdits,
        candidates: [...candidates].reverse(),
      }),
    );
    expect(first).toEqual(second);
    expect(first.map((item) => `${item.path}:${item.line}`)).toEqual([
      "src/a.ts:2",
      "src/a.ts:4",
      "src/b.ts:4",
    ]);
    // Calling twice yields byte-identical ordering and scores.
    expect(rankNextEditCandidates(request({ recentEdits, candidates }))).toEqual(
      first,
    );
  });

  it("suggests a rename at the next matching reference", () => {
    const recentEdits: RecentEdit[] = [
      {
        path: "src/date.ts",
        hunks: [
          {
            oldText: "const oldName = 1;",
            newText: "const newName = 1;",
            startLine: 1,
            endLine: 1,
          },
        ],
      },
    ];
    const ranked = rankNextEditCandidates(
      request({
        recentEdits,
        cursor: { path: "src/date.ts", line: 1, column: 1 },
        candidates: [
          {
            path: "src/date.ts",
            line: 5,
            column: 1,
            lineText: "  return oldName + 1;",
          },
        ],
      }),
    );
    expect(ranked).toHaveLength(1);
    expect(ranked[0]).toMatchObject({
      path: "src/date.ts",
      line: 5,
      reason: "rename",
      edit: {
        startLine: 5,
        startColumn: 10,
        endLine: 5,
        endColumn: 17,
        oldText: "oldName",
        newText: "newName",
      },
    });
  });

  it("ranks a paired test edit toward its implementation file", () => {
    const recentEdits: RecentEdit[] = [
      {
        path: "src/__tests__/math.test.ts",
        hunks: [
          {
            oldText: "expect(subtract(2, 1)).toBe(1);",
            newText: "expect(add(2, 1)).toBe(3);",
            startLine: 10,
            endLine: 10,
          },
        ],
      },
    ];
    const proposedEdit = {
      startLine: 1,
      startColumn: 1,
      endLine: 1,
      endColumn: 1,
      oldText: "",
      newText: "export function add(a: number, b: number) {",
    };
    const ranked = rankNextEditCandidates(
      request({
        recentEdits,
        cursor: {
          path: "src/__tests__/math.test.ts",
          line: 10,
          column: 1,
        },
        candidates: [
          {
            path: "src/other.ts",
            line: 3,
            column: 1,
            lineText: "const add = 1;",
          },
          {
            path: "src/math.ts",
            line: 1,
            column: 1,
            lineText: "// implementation",
            proposedEdit,
          },
        ],
      }),
    );
    expect(ranked[0]).toMatchObject({
      path: "src/math.ts",
      reason: "paired-test-to-implementation",
      edit: proposedEdit,
    });
    expect(pairedFileBonus("src/foo.test.ts", "src/foo.ts")).toEqual({
      score: 40,
      reason: "paired-test-to-implementation",
    });
    expect(pairedFileBonus("src/foo.ts", "src/foo.spec.ts")).toEqual({
      score: 35,
      reason: "paired-implementation-to-test",
    });
  });

  it("ranks an import addition toward a usage site", () => {
    const recentEdits: RecentEdit[] = [
      {
        path: "src/main.ts",
        hunks: [
          {
            oldText: "",
            newText: 'import { formatDate } from "./date";',
            startLine: 1,
            endLine: 1,
          },
        ],
      },
    ];
    const proposedEdit = {
      startLine: 8,
      startColumn: 1,
      endLine: 8,
      endColumn: 1,
      oldText: "",
      newText: "const label = formatDate(now);",
    };
    const ranked = rankNextEditCandidates(
      request({
        recentEdits,
        cursor: { path: "src/main.ts", line: 1, column: 1 },
        candidates: [
          {
            path: "src/other.ts",
            line: 4,
            column: 1,
            lineText: "const other = formatDate(now);",
            proposedEdit,
          },
          {
            path: "src/main.ts",
            line: 8,
            column: 1,
            lineText: "const label = formatDate(now);",
            proposedEdit,
          },
        ],
      }),
    );
    expect(ranked[0]).toMatchObject({
      path: "src/main.ts",
      reason: "import-usage",
      edit: proposedEdit,
    });
    expect(ranked.every((item) => item.reason === "import-usage")).toBe(true);
  });

  it("skips candidate lines inside the just-edited hunk", () => {
    const recentEdits: RecentEdit[] = [
      {
        path: "src/date.ts",
        hunks: [
          {
            oldText: "const oldName = 1;",
            newText: "const newName = 1;",
            startLine: 3,
            endLine: 3,
          },
        ],
      },
    ];
    expect(
      rankNextEditCandidates(
        request({
          recentEdits,
          candidates: [
            {
              path: "src/date.ts",
              line: 3,
              column: 1,
              lineText: "const oldName = 1;",
            },
          ],
        }),
      ),
    ).toEqual([]);
  });
});
