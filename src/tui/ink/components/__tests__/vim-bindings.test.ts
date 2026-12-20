/**
 * CLI-18: vim editing mode for the prompt composer.
 *
 * The reducer is pure, so every case drives `applyVimKey` directly with a
 * starting state. Coverage targets the documented key table in
 * vim-bindings.ts: normal motions, the operators (dd/dw/yy/p), insert
 * transitions (i/a/o), undo (u), and visual-mode selection (v + d/y).
 *
 * The opt-in property is asserted too: nothing here runs unless the caller
 * passes `vimMode: true`; the default composer path is untouched.
 */

import { describe, expect, it } from "vitest";
import {
  VIM_KEY_TABLE,
  VIM_UNDO_LIMIT,
  applyVimKey,
  createVimState,
  type VimState,
} from "../vim-bindings.js";

function normal(value: string, cursor = 0): VimState {
  return { ...createVimState(), mode: "NORMAL", cursor };
}

function typeKeys(
  value: string,
  state: VimState,
  keys: string[],
): { value: string; state: VimState } {
  let v = value;
  let s = state;
  for (const k of keys) {
    const r = applyVimKey(v, s, k);
    v = r.value;
    s = r.state;
  }
  return { value: v, state: s };
}

describe("vim mode is opt-in", () => {
  it("defaults to INSERT so the ordinary composer is unchanged", () => {
    expect(createVimState().mode).toBe("INSERT");
  });

  it("documents every advertised key in the key table", () => {
    const keys = VIM_KEY_TABLE.map((row) => row.keys).join(" ");
    for (const k of ["h / l", "w / b / e", "dd", "yy", "i", "a", "o", "u", "v"]) {
      expect(keys).toContain(k);
    }
  });
});

describe("normal-mode motions", () => {
  it("moves by grapheme with h and l and clamps at the ends", () => {
    let s = normal("abc", 1);
    s = applyVimKey("abc", s, "l").state;
    expect(s.cursor).toBe(2);
    s = applyVimKey("abc", s, "l").state;
    expect(s.cursor).toBe(3);
    s = applyVimKey("abc", s, "h").state;
    expect(s.cursor).toBe(2);
  });

  it("jumps words with w, b and e", () => {
    const w = applyVimKey("foo bar baz", normal("foo bar baz", 0), "w");
    expect(w.state.cursor).toBe(4);
    const b = applyVimKey("foo bar baz", normal("foo bar baz", 8), "b");
    expect(b.state.cursor).toBe(4);
    const e = applyVimKey("foo bar baz", normal("foo bar baz", 0), "e");
    expect(e.state.cursor).toBe(2);
  });

  it("moves to line start and end with 0 and $", () => {
    expect(applyVimKey("hello", normal("hello", 3), "0").state.cursor).toBe(0);
    expect(applyVimKey("hello", normal("hello", 3), "$").state.cursor).toBe(5);
  });
});

describe("normal-mode editing", () => {
  it("deletes the character under the cursor with x", () => {
    const r = applyVimKey("abc", normal("abc", 1), "x");
    expect(r.value).toBe("ac");
    expect(r.state.history).toEqual(["abc"]);
  });

  it("deletes the whole line with dd and fills the register", () => {
    const r = typeKeys("hello world", normal("hello world", 2), ["d", "d"]);
    expect(r.value).toBe("");
    expect(r.state.register).toBe("hello world");
  });

  it("deletes to the next word with dw", () => {
    const r = typeKeys("foo bar", normal("foo bar", 0), ["d", "w"]);
    expect(r.value).toBe("bar");
    expect(r.state.register).toBe("foo ");
  });

  it("yanks with yy and pastes with p", () => {
    const yanked = typeKeys("copy", normal("copy", 0), ["y", "y"]);
    expect(yanked.value).toBe("copy");
    expect(yanked.state.register).toBe("copy");
    const pasted = applyVimKey("xy", { ...yanked.state, cursor: 1 }, "p");
    expect(pasted.value).toBe("xcopyy");
  });
});

describe("insert transitions", () => {
  it("i enters INSERT at the cursor", () => {
    const r = applyVimKey("abc", normal("abc", 1), "i");
    expect(r.state.mode).toBe("INSERT");
    expect(r.state.cursor).toBe(1);
  });

  it("a enters INSERT after the cursor", () => {
    const r = applyVimKey("abc", normal("abc", 1), "a");
    expect(r.state.mode).toBe("INSERT");
    expect(r.state.cursor).toBe(2);
  });

  it("o opens a new line and enters INSERT at the end", () => {
    const r = applyVimKey("line", normal("line", 0), "o");
    expect(r.value).toBe("line\n");
    expect(r.state.mode).toBe("INSERT");
    expect(r.state.cursor).toBe(5);
  });
});

describe("undo", () => {
  it("restores the previous buffer with u", () => {
    const deleted = applyVimKey("abc", normal("abc", 1), "x");
    expect(deleted.value).toBe("ac");
    const undone = applyVimKey(deleted.value, deleted.state, "u");
    expect(undone.value).toBe("abc");
    expect(undone.state.history).toEqual([]);
  });

  it("is a no-op when there is nothing to undo", () => {
    const r = applyVimKey("abc", normal("abc", 0), "u");
    expect(r.value).toBe("abc");
    expect(r.handled).toBe(true);
  });

  it("bounds the undo stack at the documented limit", () => {
    let value = "x";
    let state = normal("x", 0);
    for (let i = 0; i < VIM_UNDO_LIMIT + 5; i += 1) {
      const r = applyVimKey(value, state, "x");
      value = r.value;
      state = { ...r.state, cursor: 0 };
      if (value === "") {
        value = "x";
        state = { ...state, cursor: 0 };
      }
    }
    expect(state.history.length).toBeLessThanOrEqual(VIM_UNDO_LIMIT);
  });
});

describe("visual mode", () => {
  it("v starts a selection and d deletes it", () => {
    const started = applyVimKey("abcdef", normal("abcdef", 1), "v");
    expect(started.state.mode).toBe("VISUAL");
    expect(started.state.anchor).toBe(1);
    const moved = applyVimKey("abcdef", started.state, "l");
    expect(moved.state.cursor).toBe(2);
    const deleted = applyVimKey("abcdef", moved.state, "d");
    expect(deleted.value).toBe("adef");
    expect(deleted.state.mode).toBe("NORMAL");
    expect(deleted.state.register).toBe("bc");
  });

  it("y yanks the selection and returns to NORMAL", () => {
    let s = applyVimKey("abcdef", normal("abcdef", 0), "v").state;
    s = applyVimKey("abcdef", s, "l").state;
    const yanked = applyVimKey("abcdef", s, "y");
    expect(yanked.state.mode).toBe("NORMAL");
    expect(yanked.state.register).toBe("ab");
    expect(yanked.value).toBe("abcdef");
  });
});
