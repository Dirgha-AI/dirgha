import { describe, expect, it } from "vitest";
import {
  ModelPickerController,
  pickerInputFromInk,
  pickerInputFromReadline,
  type PickerControllerOptions,
  type PickerInput,
} from "../model-picker-state.js";
import type { ModelChoice } from "../../intelligence/model-search.js";

function model(id: string, overrides: Partial<ModelChoice> = {}): ModelChoice {
  return {
    id,
    provider: "test",
    inputPerM: 1,
    outputPerM: 2,
    free: false,
    ...overrides,
  };
}

const MODELS: ModelChoice[] = [
  model("claude-opus-4-7", { provider: "anthropic", label: "Claude Opus 4.7" }),
  model("claude-sonnet-4-6", { provider: "anthropic", label: "Claude Sonnet 4.6" }),
  model("moonshotai/kimi-k2.6", { provider: "nvidia", label: "Kimi K2.6" }),
  model("moonshotai/kimi-k2-thinking", { provider: "nvidia", label: "Kimi K2 Thinking" }),
  model("deepseek-ai/deepseek-v4-pro", { provider: "nvidia", label: "DeepSeek V4 Pro" }),
  model("deepseek-ai/deepseek-v4-flash", { provider: "nvidia", label: "DeepSeek V4 Flash" }),
  model("inclusionai/ring-2.6-1t:free", { provider: "openrouter", free: true, inputPerM: 0, outputPerM: 0 }),
];

function key(overrides: Partial<PickerInput["key"]> = {}, ch = ""): PickerInput {
  return { ch, key: overrides };
}

function type(controller: ModelPickerController, text: string): void {
  for (const ch of text) controller.handle(key({}, ch));
}

function makeController(opts: PickerControllerOptions = {}) {
  return new ModelPickerController(MODELS, opts);
}

describe("ModelPickerController", () => {
  it("starts with the default model first, then recent models, then the rest", () => {
    const c = makeController({
      defaultModel: "claude-sonnet-4-6",
      recentModels: ["moonshotai/kimi-k2.6", "deepseek-ai/deepseek-v4-flash"],
    });
    expect(c.state.rows.slice(0, 3).map((r) => r.model.id)).toEqual([
      "claude-sonnet-4-6",
      "moonshotai/kimi-k2.6",
      "deepseek-ai/deepseek-v4-flash",
    ]);
    expect(c.state.rows[0]!.isDefault).toBe(true);
    expect(c.state.rows[1]!.isRecent).toBe(true);
    expect(c.state.cursor).toBe(0);
    expect(c.selected?.model.id).toBe("claude-sonnet-4-6");
  });

  it("filters live as the user types and resets the cursor to the best match", () => {
    const c = makeController();
    type(c, "kimi");
    expect(c.state.query).toBe("kimi");
    expect(c.state.rows.map((r) => r.model.id)).toEqual([
      "moonshotai/kimi-k2.6",
      "moonshotai/kimi-k2-thinking",
    ]);
    expect(c.state.cursor).toBe(0);
    // Moving the cursor and then typing a non-j/k character keeps filtering.
    c.handle(key({ down: true }));
    expect(c.state.cursor).toBe(1);
    c.handle(key({ ctrl: true }, "u"));
    type(c, "deepseek");
    expect(c.state.query).toBe("deepseek");
    expect(c.state.cursor).toBe(0);
    expect(c.state.rows[0]!.model.id).toBe("deepseek-ai/deepseek-v4-pro");
  });

  it("backspace edits the query and Ctrl-U clears it", () => {
    const c = makeController();
    type(c, "kimi");
    c.handle(key({ backspace: true }));
    expect(c.state.query).toBe("kim");
    c.handle(key({ ctrl: true }, "u"));
    expect(c.state.query).toBe("");
    expect(c.state.rows).toHaveLength(MODELS.length);
  });

  it("moves with arrow keys and clamps at both ends", () => {
    const c = makeController();
    c.handle(key({ up: true }));
    expect(c.state.cursor).toBe(0);
    c.handle(key({ down: true }));
    c.handle(key({ down: true }));
    expect(c.state.cursor).toBe(2);
    c.handle(key({ up: true }));
    expect(c.state.cursor).toBe(1);
    c.handle(key({ end: true }));
    expect(c.state.cursor).toBe(MODELS.length - 1);
    c.handle(key({ down: true }));
    expect(c.state.cursor).toBe(MODELS.length - 1);
    c.handle(key({ home: true }));
    expect(c.state.cursor).toBe(0);
  });

  it("j/k move while the query is empty and type once filtering", () => {
    const c = makeController();
    c.handle(key({}, "j"));
    c.handle(key({}, "j"));
    expect(c.state.cursor).toBe(2);
    expect(c.state.query).toBe("");
    c.handle(key({}, "k"));
    expect(c.state.cursor).toBe(1);
    expect(c.state.query).toBe("");

    // At the top, k starts a query so "kimi" is typeable from the initial state.
    c.handle(key({ home: true }));
    type(c, "kimi");
    expect(c.state.query).toBe("kimi");
    expect(c.state.rows.map((r) => r.model.id)).toEqual([
      "moonshotai/kimi-k2.6",
      "moonshotai/kimi-k2-thinking",
    ]);

    // Once the query is non-empty, j and k are ordinary filter characters.
    c.handle(key({ ctrl: true }, "u"));
    type(c, "k");
    c.handle(key({}, "j"));
    expect(c.state.query).toBe("kj");
  });

  it("j at the bottom starts a query with j", () => {
    const c = makeController();
    c.handle(key({ end: true }));
    c.handle(key({}, "j"));
    expect(c.state.query).toBe("j");
  });

  it("Ctrl-N/Ctrl-P/Ctrl-J/Ctrl-K move even while filtering", () => {
    const c = makeController();
    type(c, "kimi");
    c.handle(key({ ctrl: true }, "n"));
    expect(c.state.cursor).toBe(1);
    c.handle(key({ ctrl: true }, "p"));
    expect(c.state.cursor).toBe(0);
    c.handle(key({ ctrl: true }, "j"));
    expect(c.state.cursor).toBe(1);
    c.handle(key({ ctrl: true }, "k"));
    expect(c.state.cursor).toBe(0);
    expect(c.state.query).toBe("kimi");
  });

  it("Enter picks the highlighted model", () => {
    const c = makeController();
    c.handle(key({ down: true }));
    const state = c.handle(key({ enter: true }));
    expect(state.done).toBe(true);
    expect(state.cancelled).toBe(false);
    expect(state.selectedId).toBe("claude-sonnet-4-6");
  });

  it("Enter does nothing when there are no matches", () => {
    const c = makeController();
    type(c, "zzzzz");
    expect(c.state.rows).toEqual([]);
    const state = c.handle(key({ enter: true }));
    expect(state.done).toBe(false);
    expect(state.selectedId).toBeNull();
  });

  it("Esc clears a non-empty query first, then cancels", () => {
    const c = makeController();
    type(c, "kimi");
    let state = c.handle(key({ escape: true }));
    expect(state.query).toBe("");
    expect(state.done).toBe(false);
    expect(state.rows).toHaveLength(MODELS.length);
    state = c.handle(key({ escape: true }));
    expect(state.done).toBe(true);
    expect(state.cancelled).toBe(true);
    expect(state.selectedId).toBeNull();
  });

  it("Tab completes the query to the highlighted model id", () => {
    const c = makeController();
    type(c, "kimi");
    const state = c.handle(key({ tab: true }));
    expect(state.query).toBe("moonshotai/kimi-k2.6");
    expect(state.rows[0]!.model.id).toBe("moonshotai/kimi-k2.6");
    expect(state.cursor).toBe(0);
    const picked = c.handle(key({ enter: true }));
    expect(picked.selectedId).toBe("moonshotai/kimi-k2.6");
  });

  it("digit keys 1-9 pick by position while the query is empty", () => {
    const c = makeController();
    const state = c.handle(key({}, "2"));
    expect(state.done).toBe(true);
    expect(state.selectedId).toBe("claude-sonnet-4-6");
  });

  it("digits are filter characters once a query is non-empty", () => {
    const c = makeController();
    type(c, "k2");
    expect(c.state.query).toBe("k2");
    expect(c.state.rows.map((r) => r.model.id)).toEqual([
      "moonshotai/kimi-k2.6",
      "moonshotai/kimi-k2-thinking",
    ]);
  });

  it("ignores input after the picker is done", () => {
    const c = makeController();
    c.handle(key({ enter: true }));
    const state = c.handle(key({ down: true }));
    expect(state.selectedId).toBe("claude-opus-4-7");
    expect(state.cursor).toBe(0);
  });

  it("scrolls the visible window to keep the cursor in view", () => {
    const c = makeController({ pageSize: 3 });
    expect(c.visibleRows.map((r) => r.model.id)).toEqual([
      "claude-opus-4-7",
      "claude-sonnet-4-6",
      "moonshotai/kimi-k2.6",
    ]);
    for (let i = 0; i < 4; i++) c.handle(key({ down: true }));
    expect(c.state.cursor).toBe(4);
    expect(c.state.scrollOffset).toBe(2);
    expect(c.visibleRows.map((r) => r.model.id)).toEqual([
      "moonshotai/kimi-k2.6",
      "moonshotai/kimi-k2-thinking",
      "deepseek-ai/deepseek-v4-pro",
    ]);
    c.handle(key({ home: true }));
    expect(c.state.scrollOffset).toBe(0);
    c.handle(key({ end: true }));
    expect(c.state.scrollOffset).toBe(MODELS.length - 3);
    expect(c.visibleRows.at(-1)?.model.id).toBe("inclusionai/ring-2.6-1t:free");
  });

  it("page up/down move by a page and query changes reset the scroll", () => {
    const c = makeController({ pageSize: 2 });
    c.handle(key({ pageDown: true }));
    expect(c.state.cursor).toBe(2);
    expect(c.state.scrollOffset).toBe(1);
    c.handle(key({ pageUp: true }));
    expect(c.state.cursor).toBe(0);
    expect(c.state.scrollOffset).toBe(0);
    c.handle(key({ pageDown: true }));
    type(c, "kimi");
    expect(c.state.cursor).toBe(0);
    expect(c.state.scrollOffset).toBe(0);
  });

  it("setPageSize keeps the cursor visible", () => {
    const c = makeController({ pageSize: 10 });
    c.handle(key({ end: true }));
    c.setPageSize(3);
    expect(c.state.cursor).toBe(MODELS.length - 1);
    expect(c.state.scrollOffset).toBe(MODELS.length - 3);
  });

  it("Ctrl-C cancels even with a non-empty query", () => {
    const c = makeController();
    type(c, "kimi");
    const state = c.handle(key({ ctrl: true }, "c"));
    expect(state.done).toBe(true);
    expect(state.cancelled).toBe(true);
    expect(state.selectedId).toBeNull();
  });
});

describe("picker input adapters", () => {
  it("maps Ink keys", () => {
    expect(pickerInputFromInk("", { upArrow: true }).key.up).toBe(true);
    expect(pickerInputFromInk("", { downArrow: true }).key.down).toBe(true);
    expect(pickerInputFromInk("\r", { return: true }).key.enter).toBe(true);
    expect(pickerInputFromInk("\n", {}).key.enter).toBe(true);
    expect(pickerInputFromInk("", { escape: true }).key.escape).toBe(true);
    expect(pickerInputFromInk("", { backspace: true }).key.backspace).toBe(true);
    expect(pickerInputFromInk("", { tab: true }).key.tab).toBe(true);
    expect(pickerInputFromInk("u", { ctrl: true })).toMatchObject({
      ch: "u",
      key: { ctrl: true },
    });
    expect(pickerInputFromInk("k", {})).toMatchObject({ ch: "k" });
  });

  it("maps readline keypress events", () => {
    expect(pickerInputFromReadline(undefined, { name: "up" }).key.up).toBe(true);
    expect(pickerInputFromReadline(undefined, { name: "down" }).key.down).toBe(true);
    expect(pickerInputFromReadline("\r", { name: "return" }).key.enter).toBe(true);
    expect(pickerInputFromReadline("\n", { name: "enter" }).key.enter).toBe(true);
    expect(pickerInputFromReadline(undefined, { name: "escape", meta: true }).key.escape).toBe(true);
    expect(pickerInputFromReadline("", { name: "backspace" }).key.backspace).toBe(true);
    expect(pickerInputFromReadline("\t", { name: "tab" }).key.tab).toBe(true);
    expect(pickerInputFromReadline("\x15", { name: "u", ctrl: true })).toMatchObject({
      ch: "u",
      key: { ctrl: true },
    });
    expect(pickerInputFromReadline("\x0b", { name: "k", ctrl: true })).toMatchObject({
      ch: "k",
      key: { ctrl: true },
    });
    expect(pickerInputFromReadline("\x0e", { name: "n", ctrl: true })).toMatchObject({
      ch: "n",
      key: { ctrl: true },
    });
    expect(pickerInputFromReadline("\x10", { name: "p", ctrl: true })).toMatchObject({
      ch: "p",
      key: { ctrl: true },
    });
    expect(pickerInputFromReadline("\x03", { name: "c", ctrl: true })).toMatchObject({
      ch: "c",
      key: { ctrl: true },
    });
    expect(pickerInputFromInk("c", { ctrl: true })).toMatchObject({
      ch: "c",
      key: { ctrl: true },
    });
    expect(pickerInputFromReadline("k", { name: "k" })).toMatchObject({ ch: "k" });
    expect(pickerInputFromReadline(undefined, { name: "up" }).ch).toBe("");
  });
});
