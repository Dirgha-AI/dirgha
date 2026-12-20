import { describe, expect, it } from "vitest";

import {
  candidateLocationsFromText,
  createDeterministicNextEditProvider,
  hunkFromTextEdit,
  pushRecentEdit,
} from "./provider";

describe("next-edit provider helpers", () => {
  it("builds a bounded line hunk from one edit", () => {
    const hunk = hunkFromTextEdit(
      "line one\nconst oldName = 1;\nline three",
      "line one\nconst newName = 1;\nline three",
    );
    expect(hunk).toEqual({
      oldText: "const oldName = 1;",
      newText: "const newName = 1;",
      startLine: 2,
      endLine: 2,
    });
    expect(hunkFromTextEdit("same", "same")).toBeNull();
  });

  it("turns text into candidate locations and caps the count", () => {
    const candidates = candidateLocationsFromText(
      "src/a.ts",
      "first\nsecond\nthird",
    );
    expect(candidates).toEqual([
      { path: "src/a.ts", line: 1, column: 1, lineText: "first" },
      { path: "src/a.ts", line: 2, column: 1, lineText: "second" },
      { path: "src/a.ts", line: 3, column: 1, lineText: "third" },
    ]);
    expect(candidateLocationsFromText("a.ts", "1\n2\n3", 2)).toHaveLength(2);
  });

  it("keeps only the most recent edits", () => {
    const edits = [
      { path: "a.ts", hunks: [] },
      { path: "b.ts", hunks: [] },
      { path: "c.ts", hunks: [] },
    ];
    expect(pushRecentEdit(edits, { path: "d.ts", hunks: [] }, 2)).toEqual([
      { path: "c.ts", hunks: [] },
      { path: "d.ts", hunks: [] },
    ]);
  });

  it("predicts deterministically and honors an aborted signal", async () => {
    const provider = createDeterministicNextEditProvider();
    const request = {
      recentEdits: [
        {
          path: "src/a.ts",
          hunks: [
            {
              oldText: "const oldName = 1;",
              newText: "const newName = 1;",
              startLine: 1,
              endLine: 1,
            },
          ],
        },
      ],
      cursor: { path: "src/a.ts", line: 1, column: 1 },
      candidates: [
        {
          path: "src/a.ts",
          line: 2,
          column: 1,
          lineText: "return oldName;",
        },
      ],
    };
    const first = await provider.predict(request);
    const second = await provider.predict(request);
    expect(first).toEqual(second);
    expect(first).toHaveLength(1);

    const controller = new AbortController();
    controller.abort();
    await expect(
      provider.predict(request, { signal: controller.signal }),
    ).rejects.toMatchObject({ name: "AbortError" });
  });
});
