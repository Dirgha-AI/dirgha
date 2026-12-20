import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { Item, Turn } from "../../generated/app-server";
import type {
  Recommendation,
  RecommendationProvider,
  RecommendationRequest,
} from "./types";
import { normalizeRecommendations, useRecommendations } from "./useRecommendations";

function turn(
  id: string,
  ordinal: number,
  status: Turn["status"],
  threadId = "thread-1",
): Turn {
  return {
    id,
    threadId,
    ordinal,
    prompt: "Repair the projection",
    status,
    stopReason: null,
    errorCode: null,
    errorMessage: null,
    startedAt: "2026-12-19T10:00:00Z",
    completedAt: status === "completed" ? "2026-12-19T10:01:00Z" : null,
  };
}

function editItem(id: string, ordinal: number, path: string): Item {
  return {
    id,
    threadId: "thread-1",
    turnId: "turn-1",
    ordinal,
    kind: "tool_call",
    status: "completed",
    summary: `Edit ${path}`,
    payload: {
      callId: id,
      name: "edit",
      detail: path,
      activity: { kind: "edit", label: "Edit", subject: path },
    },
    createdAt: "2026-12-19T10:00:30Z",
    updatedAt: "2026-12-19T10:00:40Z",
  };
}

function card(id: string, turnId = "turn-1"): Recommendation {
  return {
    id: `${turnId}:${id}`,
    kind: "explain-diff",
    title: "Explain the diff",
    prompt: "Explain the changes you just made.",
  };
}

function options(
  provider: RecommendationProvider,
  overrides: Partial<Parameters<typeof useRecommendations>[0]> = {},
) {
  return {
    threadId: "thread-1",
    turns: [turn("turn-1", 1, "completed")],
    items: [editItem("item-1", 1, "src/a.ts")],
    busy: false,
    provider,
    ...overrides,
  };
}

afterEach(cleanup);

describe("useRecommendations", () => {
  it("generates cards from the finished Turn's own context", async () => {
    const recommend = vi.fn(
      async (_request: RecommendationRequest) => [card("explain-diff")],
    );
    const provider: RecommendationProvider = { recommend };
    const { result } = renderHook(() => useRecommendations(options(provider)));

    await waitFor(() => expect(result.current.recommendations).toHaveLength(1));
    expect(result.current.status).toBe("ready");
    expect(recommend).toHaveBeenCalledTimes(1);
    const request = recommend.mock.calls[0][0];
    expect(request.context.changedFiles).toEqual(["src/a.ts"]);
    expect(request.context.turnId).toBe("turn-1");
    expect(request.signal).toBeInstanceOf(AbortSignal);
  });

  it("shows nothing while a Turn streams, and asks no provider", async () => {
    const provider = { recommend: vi.fn(async () => [card("explain-diff")]) };
    const { result } = renderHook(() =>
      useRecommendations(
        options(provider, { turns: [turn("turn-1", 1, "running")] }),
      ),
    );
    expect(result.current.recommendations).toEqual([]);
    expect(result.current.status).toBe("idle");
    expect(provider.recommend).not.toHaveBeenCalled();

    const busy = renderHook(() =>
      useRecommendations(options(provider, { busy: true })),
    );
    expect(busy.result.current.recommendations).toEqual([]);
    expect(provider.recommend).not.toHaveBeenCalled();
  });

  it("degrades silently when the provider fails", async () => {
    const provider = {
      recommend: vi.fn(async () => {
        throw new Error("provider unavailable");
      }),
    };
    const { result } = renderHook(() => useRecommendations(options(provider)));

    await waitFor(() => expect(result.current.status).toBe("failed"));
    expect(result.current.recommendations).toEqual([]);
  });

  it("degrades silently when the provider throws before returning a promise", () => {
    const provider = {
      recommend: vi.fn(() => {
        throw new Error("synchronous failure");
      }),
    };
    const { result } = renderHook(() => useRecommendations(options(provider)));
    expect(result.current.status).toBe("failed");
    expect(result.current.recommendations).toEqual([]);
  });

  it("accepting and dismissing remove the card without sending anything", async () => {
    const provider = {
      recommend: vi.fn(async () => [card("one"), card("two")]),
    };
    const { result } = renderHook(() => useRecommendations(options(provider)));
    await waitFor(() => expect(result.current.recommendations).toHaveLength(2));

    act(() => result.current.accept(result.current.recommendations[0]));
    expect(result.current.recommendations.map((entry) => entry.id)).toEqual([
      "turn-1:two",
    ]);

    act(() => result.current.dismiss(result.current.recommendations[0]));
    expect(result.current.recommendations).toEqual([]);
  });

  it("ignores an answer for a Turn the reader has moved past", async () => {
    const pending = new Map<string, (cards: Recommendation[]) => void>();
    const provider: RecommendationProvider = {
      recommend: ({ context }) =>
        new Promise<Recommendation[]>((resolve) => {
          pending.set(context.turnId, resolve);
        }),
    };
    const { result, rerender } = renderHook(
      (props: Parameters<typeof useRecommendations>[0]) =>
        useRecommendations(props),
      { initialProps: options(provider) },
    );

    rerender(
      options(provider, {
        turns: [
          turn("turn-1", 1, "completed"),
          turn("turn-2", 2, "completed"),
        ],
      }),
    );

    await act(async () => {
      pending.get("turn-2")?.([card("explain-diff", "turn-2")]);
    });
    await act(async () => {
      pending.get("turn-1")?.([card("explain-diff", "turn-1")]);
    });

    expect(result.current.recommendations.map((entry) => entry.id)).toEqual([
      "turn-2:explain-diff",
    ]);
  });

  it("forgets dismissals when the Session changes", async () => {
    const provider = { recommend: vi.fn(async () => [card("one")]) };
    const { result, rerender } = renderHook(
      (props: Parameters<typeof useRecommendations>[0]) =>
        useRecommendations(props),
      { initialProps: options(provider) },
    );
    await waitFor(() => expect(result.current.recommendations).toHaveLength(1));
    act(() => result.current.dismiss(result.current.recommendations[0]));
    expect(result.current.recommendations).toEqual([]);

    rerender(
      options(provider, {
        threadId: "thread-2",
        turns: [turn("turn-9", 1, "completed", "thread-2")],
        items: [],
      }),
    );
    await waitFor(() => expect(result.current.recommendations).toHaveLength(1));
  });
});

describe("normalizeRecommendations", () => {
  it("drops malformed cards, dedupes and caps the list", () => {
    const noisy = [
      { id: "a", kind: "explain-diff", title: "A", prompt: "Do A" },
      { id: "a", kind: "explain-diff", title: "A again", prompt: "Do A again" },
      { id: "b", kind: "not-a-kind", title: "B", prompt: "Do B" },
      { id: "c", kind: "add-tests", title: "  ", prompt: "Do C" },
      { id: "d", kind: "summarize", title: "D", prompt: "Do D" },
      null,
      "nope",
      { id: "", kind: "summarize", title: "E", prompt: "Do E" },
      { id: "f", kind: "open-file", title: "F", prompt: "Do F", path: " src/f.ts " },
      { id: "g", kind: "diagnose", title: "G", prompt: "Do G" },
      { id: "h", kind: "verify", title: "H", prompt: "Do H" },
      { id: "i", kind: "next-step", title: "I", prompt: "Do I" },
    ];
    const cards = normalizeRecommendations(noisy);
    expect(cards.map((entry) => entry.id)).toEqual(["a", "d", "f", "g"]);
    expect(cards[2].path).toBe("src/f.ts");
    expect(normalizeRecommendations({})).toEqual([]);
  });
});
