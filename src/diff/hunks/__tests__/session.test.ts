import { describe, expect, it } from "vitest";
import { unifiedDiff } from "../../../tools/diff.js";
import { parseUnifiedPatch } from "../parse.js";
import { HunkReviewSession } from "../session.js";
import { decodeReviewKey, keysFromNames, splitKeyChunks, ArrayKeyInput, REVIEW_HELP } from "../keys.js";
import { renderHunkList, renderReview, sanitizeForDisplay } from "../render.js";
import { runHunkReview } from "../review.js";

const BEFORE = ["one", "two", "three", "four", "five", "six", "seven", "eight"].join("\n") + "\n";
const AFTER = BEFORE.replace("two", "TWO").replace("seven", "SEVEN");
const PATCH = unifiedDiff(BEFORE, AFTER, {
  context: 1,
  fromLabel: "a/app.ts",
  toLabel: "b/app.ts",
});

function session(): HunkReviewSession {
  return new HunkReviewSession(parseUnifiedPatch(PATCH));
}

describe("HunkReviewSession", () => {
  it("starts with every hunk pending and the cursor at the top", () => {
    const s = session();
    expect(s.length).toBe(2);
    expect(s.cursor).toBe(0);
    expect(s.counts()).toEqual({ accept: 0, reject: 0, pending: 2, total: 2 });
  });

  it("clamps cursor movement", () => {
    const s = session();
    s.move(-1);
    expect(s.cursor).toBe(0);
    s.move(10);
    expect(s.cursor).toBe(1);
    s.moveTo(-5);
    expect(s.cursor).toBe(0);
  });

  it("tracks accept/reject/pending decisions", () => {
    const s = session();
    s.accept();
    s.move(1);
    s.reject();
    expect(s.counts()).toEqual({ accept: 1, reject: 1, pending: 0, total: 2 });
    expect(s.decisions()).toEqual([
      { path: "app.ts", hunkIndex: 0, action: "accept" },
      { path: "app.ts", hunkIndex: 1, action: "reject" },
    ]);
  });

  it("cycles pending -> accept -> reject -> pending", () => {
    const s = session();
    s.cycle();
    expect(s.current()!.decision).toBe("accept");
    s.cycle();
    expect(s.current()!.decision).toBe("reject");
    s.cycle();
    expect(s.current()!.decision).toBe("pending");
  });

  it("supports accept-all, reject-all and reset-all", () => {
    const s = session();
    s.acceptAll();
    expect(s.counts().accept).toBe(2);
    s.rejectAll();
    expect(s.counts().reject).toBe(2);
    s.resetAll();
    expect(s.counts().pending).toBe(2);
  });
});

describe("review keys", () => {
  it("decodes navigation and decision keys", () => {
    expect(decodeReviewKey("j")).toBe("down");
    expect(decodeReviewKey("k")).toBe("up");
    expect(decodeReviewKey("\x1b[A")).toBe("up");
    expect(decodeReviewKey("\x1b[B")).toBe("down");
    expect(decodeReviewKey("a")).toBe("accept");
    expect(decodeReviewKey("r")).toBe("reject");
    expect(decodeReviewKey("A")).toBe("accept-all");
    expect(decodeReviewKey("R")).toBe("reject-all");
    expect(decodeReviewKey("\r")).toBe("apply");
    expect(decodeReviewKey("q")).toBe("quit");
    expect(decodeReviewKey("\x03")).toBe("quit");
    expect(decodeReviewKey("z")).toBe("unknown");
  });

  it("parses --keys names and rejects unknown ones", () => {
    expect(keysFromNames("down,accept,apply")).toEqual(["\x1b[B", "a", "\r"]);
    expect(() => keysFromNames("down,nope")).toThrow(/unknown key name/);
  });

  it("splits a raw chunk into key sequences", () => {
    expect(splitKeyChunks("ja\x1b[Bq")).toEqual(["j", "a", "\x1b[B", "q"]);
  });
});

describe("runHunkReview", () => {
  it("drives the session from the injected key stream", async () => {
    const s = session();
    const input = new ArrayKeyInput(["j", "a", "\r"]);
    const frames: string[] = [];
    const result = await runHunkReview(s, input, { write: (t) => frames.push(t) });
    expect(result).toEqual({ status: "apply", keys: 3 });
    expect(s.cursor).toBe(1);
    expect(s.entries[1]!.decision).toBe("accept");
    // initial frame + one frame per accepted key (apply returns before render)
    expect(frames.length).toBe(3);
  });

  it("quits without decisions on q", async () => {
    const s = session();
    const result = await runHunkReview(s, new ArrayKeyInput(["q"]), {
      write: () => {},
    });
    expect(result.status).toBe("quit");
    expect(s.decisions()).toEqual([]);
  });

  it("treats EOF as quit", async () => {
    const s = session();
    const result = await runHunkReview(s, new ArrayKeyInput([]), {
      write: () => {},
    });
    expect(result).toEqual({ status: "quit", keys: 0 });
  });

  it("accept-all and reject-all keys set every decision", async () => {
    const s = session();
    await runHunkReview(s, new ArrayKeyInput(["A", "R", "\r"]), {
      write: () => {},
    });
    expect(s.entries.every((e) => e.decision === "reject")).toBe(true);
  });
});

describe("render", () => {
  it("renders the hunk list with stable ids", () => {
    const parsed = parseUnifiedPatch(PATCH);
    const refs = new HunkReviewSession(parsed).entries;
    const text = renderHunkList(refs);
    expect(text).toContain("2 hunk(s):");
    for (const ref of refs) expect(text).toContain(ref.id);
  });

  it("renders a review frame with the current hunk body", () => {
    const s = session();
    s.accept();
    const text = renderReview(s);
    expect(text).toContain("hunk review · 2 hunk(s) · 1 accepted");
    expect(text).toContain("▶ [1] ✓");
    expect(text).toContain("-two");
    expect(text).toContain("+TWO");
    expect(text).toContain(REVIEW_HELP);
  });

  it("renders deterministically", () => {
    const a = renderReview(session(), { maxHunkLines: 3 });
    const b = renderReview(session(), { maxHunkLines: 3 });
    expect(a).toBe(b);
  });

  it("strips escape sequences and control characters from diff content", () => {
    expect(sanitizeForDisplay("\x1b[31mred\x1b[0m \x07bell\r")).toBe("red bell");
  });

  it("truncates long hunk bodies with an honest count", () => {
    const s = session();
    const text = renderReview(s, { maxHunkLines: 1 });
    expect(text).toMatch(/… \d+ more line\(s\)/);
  });
});
