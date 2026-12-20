import { afterEach, describe, expect, it, vi } from "vitest";

import {
  createLocalRecommendationProvider,
  recommendationsForContext,
} from "./localProvider";
import type { RecommendationContext } from "./types";

function context(
  overrides: Partial<RecommendationContext> = {},
): RecommendationContext {
  return {
    turnId: "turn-2",
    status: "completed",
    instruction: "Repair the projection",
    changedFiles: [],
    hasDiff: false,
    lastCommand: null,
    testOutcome: null,
    failed: false,
    ...overrides,
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("recommendationsForContext", () => {
  it("offers tests, an explanation, the changed file and a summary after edits", () => {
    const cards = recommendationsForContext(
      context({ changedFiles: ["src/a.ts", "src/b.ts"] }),
    );
    expect(cards.map((card) => card.kind)).toEqual([
      "add-tests",
      "explain-diff",
      "open-file",
      "summarize",
    ]);
    const open = cards.find((card) => card.kind === "open-file");
    expect(open?.path).toBe("src/b.ts");
    expect(open?.prompt).toContain("src/b.ts");
    for (const card of cards) {
      expect(card.id.startsWith("turn-2:")).toBe(true);
      expect(card.prompt.trim().length).toBeGreaterThan(0);
    }
  });

  it("stops asking for tests once they ran", () => {
    const cards = recommendationsForContext(
      context({ changedFiles: ["src/a.ts"], testOutcome: "passed" }),
    );
    expect(cards.map((card) => card.kind)).not.toContain("add-tests");
    expect(cards[0].kind).toBe("explain-diff");
  });

  it("leads with a diagnosis when the Turn failed", () => {
    const cards = recommendationsForContext(
      context({
        status: "failed",
        failed: true,
        changedFiles: ["src/a.ts"],
        testOutcome: "failed",
      }),
    );
    expect(cards[0].kind).toBe("diagnose");
    expect(cards.map((card) => card.kind)).toContain("fix-tests");
    expect(cards.length).toBeLessThanOrEqual(4);
  });

  it("offers a re-run when the Turn only ran a command", () => {
    const cards = recommendationsForContext(
      context({ lastCommand: "npm test -- --watch=false" }),
    );
    expect(cards[0].kind).toBe("verify");
    expect(cards[0].prompt).toContain("npm test");
    expect(cards[1].kind).toBe("summarize");
  });

  it("always offers between two and four cards", () => {
    const shapes: RecommendationContext[] = [
      context(),
      context({ changedFiles: ["a.ts"] }),
      context({ hasDiff: true }),
      context({ failed: true, status: "failed" }),
      context({ status: "interrupted" }),
      context({ lastCommand: "ls" }),
      context({ changedFiles: ["a.ts"], testOutcome: "failed" }),
      context({ testOutcome: "passed" }),
    ];
    for (const shape of shapes) {
      const cards = recommendationsForContext(shape);
      expect(cards.length).toBeGreaterThanOrEqual(2);
      expect(cards.length).toBeLessThanOrEqual(4);
      const ids = new Set(cards.map((card) => card.id));
      expect(ids.size).toBe(cards.length);
      const kinds = new Set(cards.map((card) => card.kind));
      expect(kinds.size).toBe(cards.length);
    }
  });

  it("is deterministic", () => {
    const shape = context({ changedFiles: ["src/a.ts"], lastCommand: "make" });
    expect(recommendationsForContext(shape)).toEqual(
      recommendationsForContext(shape),
    );
  });
});

describe("createLocalRecommendationProvider", () => {
  it("answers from local rules without touching the network", async () => {
    const fetchSpy = vi.fn(() => {
      throw new Error("network is not available");
    });
    vi.stubGlobal("fetch", fetchSpy);
    const provider = createLocalRecommendationProvider();
    const cards = await provider.recommend({
      context: context({ changedFiles: ["src/a.ts"] }),
    });
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(cards.map((card) => card.kind)).toContain("explain-diff");
  });

  it("refuses an aborted request instead of answering late", async () => {
    const provider = createLocalRecommendationProvider();
    const controller = new AbortController();
    controller.abort();
    await expect(
      provider.recommend({ context: context(), signal: controller.signal }),
    ).rejects.toMatchObject({ name: "AbortError" });
  });
});
