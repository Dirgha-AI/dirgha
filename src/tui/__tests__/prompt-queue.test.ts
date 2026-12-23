import { describe, expect, it } from "vitest";
import {
  applyQueueCommand,
  drainForRun,
  drainSteers,
  editQueued,
  enqueuePrompt,
  formatQueueItem,
  lastQueued,
  moveQueued,
  parseQueueCommand,
  pendingSteers,
  removeQueued,
  setQueuedMode,
  type QueuedPrompt,
} from "../prompt-queue.js";

function item(id: string, text: string, mode: "queue" | "steer" = "queue"): QueuedPrompt {
  return { id, text, mode };
}

const a = item("a", "first");
const b = item("b", "second");
const c = item("c", "third");

describe("prompt queue", () => {
  it("appends in submission order and trims text", () => {
    const q = enqueuePrompt(enqueuePrompt([], { ...a, text: "  first  " }), b);
    expect(q.map((x) => x.text)).toEqual(["first", "second"]);
  });

  it("ignores empty messages", () => {
    expect(enqueuePrompt([], item("x", "   "))).toEqual([]);
  });

  it("moves an item up and down, preserving everyone else", () => {
    const q = [a, b, c];
    expect(moveQueued(q, "c", -1).map((x) => x.id)).toEqual(["a", "c", "b"]);
    expect(moveQueued(q, "a", 1).map((x) => x.id)).toEqual(["b", "a", "c"]);
    // Clamped at the ends.
    expect(moveQueued(q, "a", -5).map((x) => x.id)).toEqual(["a", "b", "c"]);
    expect(moveQueued(q, "c", 5).map((x) => x.id)).toEqual(["a", "b", "c"]);
  });

  it("edits, removes and clears items by id", () => {
    const q = [a, b];
    expect(editQueued(q, "a", "rewritten")).toEqual([item("a", "rewritten"), b]);
    expect(editQueued(q, "a", "   ")).toEqual([b]);
    expect(removeQueued(q, "b")).toEqual([a]);
    expect(lastQueued(q)?.id).toBe("b");
  });

  it("splits steer items from post-turn items", () => {
    const q = [a, { ...b, mode: "steer" as const }, c];
    expect(pendingSteers(q).map((x) => x.id)).toEqual(["b"]);
    expect(drainSteers(q).map((x) => x.id)).toEqual(["a", "c"]);
  });

  it("drains everything for the post-turn run, including un-injected steers", () => {
    const q = [a, { ...b, mode: "steer" as const }];
    expect(drainForRun(q)).toEqual(q);
  });

  it("toggles a single item's mode without touching order", () => {
    const q = setQueuedMode([a, b], "b", "steer");
    expect(q.map((x) => [x.id, x.mode])).toEqual([
      ["a", "queue"],
      ["b", "steer"],
    ]);
  });

  it("formats items with their position and steer tag", () => {
    expect(formatQueueItem({ ...b, mode: "steer" }, 1)).toBe("2. [steer] second");
  });
});

describe("queue control commands", () => {
  it("only claims /queue lines", () => {
    expect(parseQueueCommand("fix the bug")).toBeNull();
    expect(parseQueueCommand("/queued")).toBeNull();
    expect(parseQueueCommand("/queue")).toEqual({ kind: "list" });
  });

  it("parses every supported subcommand with 0-based indices", () => {
    expect(parseQueueCommand("/queue clear")).toEqual({ kind: "clear" });
    expect(parseQueueCommand("/queue edit 2")).toEqual({ kind: "edit", index: 1 });
    expect(parseQueueCommand("/queue edit 2 new text")).toEqual({
      kind: "edit",
      index: 1,
      text: "new text",
    });
    expect(parseQueueCommand("/queue rm 1")).toEqual({ kind: "remove", index: 0 });
    expect(parseQueueCommand("/queue up 3")).toEqual({ kind: "move", index: 2, delta: -1 });
    expect(parseQueueCommand("/queue down 1")).toEqual({ kind: "move", index: 0, delta: 1 });
    expect(parseQueueCommand("/queue steer 2")).toEqual({ kind: "mode", index: 1, mode: "steer" });
    expect(parseQueueCommand("/queue queue 2")).toEqual({ kind: "mode", index: 1, mode: "queue" });
  });

  it("returns usage for bad arguments", () => {
    for (const line of ["/queue edit", "/queue rm x", "/queue nope", "/queue up 0"]) {
      expect(parseQueueCommand(line)?.kind).toBe("help");
    }
  });

  it("applies list/clear/reorder/mode/edit outcomes", () => {
    const q = [a, b];
    const list = applyQueueCommand(q, { kind: "list" });
    expect(list.queue).toEqual(q);
    expect(list.output).toContain("1. first");
    expect(list.output).toContain("2. second");

    expect(applyQueueCommand(q, { kind: "clear" })).toMatchObject({
      queue: [],
      output: "Cleared 2 queued message(s).",
    });

    const moved = applyQueueCommand(q, { kind: "move", index: 1, delta: -1 });
    expect(moved.queue.map((x) => x.id)).toEqual(["b", "a"]);
    expect(moved.output).toContain("position 1");

    const steered = applyQueueCommand(q, { kind: "mode", index: 0, mode: "steer" });
    expect(steered.queue[0]?.mode).toBe("steer");

    const pulled = applyQueueCommand(q, { kind: "edit", index: 1 });
    expect(pulled.queue.map((x) => x.id)).toEqual(["a"]);
    expect(pulled.editText).toBe("second");

    const replaced = applyQueueCommand(q, { kind: "edit", index: 0, text: "new" });
    expect(replaced.queue[0]?.text).toBe("new");
  });

  it("reports out-of-range positions without mutating", () => {
    const q = [a];
    const out = applyQueueCommand(q, { kind: "remove", index: 4 });
    expect(out.queue).toEqual(q);
    expect(out.output).toContain("position 5");
  });
});

describe("prompt queue cancellation", () => {
  it("removes a cancelled message without disturbing delivery order", () => {
    const q = enqueuePrompt(enqueuePrompt(enqueuePrompt([], a), b), c);
    const cancelled = removeQueued(q, b.id);
    expect(cancelled.map((x) => x.text)).toEqual(["first", "third"]);
    expect(drainForRun(cancelled).map((x) => x.id)).toEqual(["a", "c"]);
  });

  it("cancels the head and still delivers the rest in submission order", () => {
    const cancelled = removeQueued([a, b, c], a.id);
    expect(drainForRun(cancelled).map((x) => x.id)).toEqual(["b", "c"]);
  });

  it("cancels by position through /queue rm while a turn runs", () => {
    const command = parseQueueCommand("/queue rm 2");
    expect(command).toEqual({ kind: "remove", index: 1 });
    const out = applyQueueCommand([a, b, c], command!);
    expect(out.output).toContain("Removed message 2.");
    expect(drainForRun(out.queue).map((x) => x.id)).toEqual(["a", "c"]);
  });

  it("cancels everything through /queue clear", () => {
    const out = applyQueueCommand([a, b, c], { kind: "clear" });
    expect(out.queue).toEqual([]);
    expect(out.output).toContain("Cleared 3 queued message(s).");
  });

  it("delivers steers at the step boundary in submission order", () => {
    const q = [
      item("s1", "steer one", "steer"),
      item("q1", "after one"),
      item("s2", "steer two", "steer"),
    ];
    expect(pendingSteers(q).map((x) => x.id)).toEqual(["s1", "s2"]);
    expect(drainSteers(q).map((x) => x.id)).toEqual(["q1"]);
  });

  it("cancelling a steer stops it reaching the running turn", () => {
    const q = [
      item("s1", "steer one", "steer"),
      item("s2", "steer two", "steer"),
      item("q1", "after"),
    ];
    const cancelled = removeQueued(q, "s1");
    expect(pendingSteers(cancelled).map((x) => x.id)).toEqual(["s2"]);
    expect(drainForRun(cancelled).map((x) => x.id)).toEqual(["s2", "q1"]);
  });
});
