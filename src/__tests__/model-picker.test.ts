import { describe, it, expect, vi } from "vitest";
import {
  ModelPickerController,
  pickerInputFromInk,
} from "../cli/model-picker-state.js";
import type { ModelChoice } from "../intelligence/model-search.js";

/**
 * ModelPicker key-handler behaviour, exercised through the real controller
 * shared by the Ink TUI picker and the plain readline picker.
 */
function makeController(ids = ["model-a", "model-b", "model-c"]) {
  const models: ModelChoice[] = ids.map((id) => ({
    id,
    provider: "test",
    inputPerM: 1,
    outputPerM: 2,
    free: false,
  }));
  return new ModelPickerController(models, { pageSize: 10 });
}

function press(
  controller: ModelPickerController,
  ch: string,
  key: Record<string, unknown> = {},
) {
  return controller.handle(pickerInputFromInk(ch, key));
}

describe("ModelPicker key handler", () => {
  it("picks current cursor model on Enter", () => {
    const c = makeController();
    press(c, "", { downArrow: true });
    const state = press(c, "\r", { return: true });
    expect(state.done).toBe(true);
    expect(state.selectedId).toBe("model-b");
    expect(state.cancelled).toBe(false);
  });

  it("does nothing on Enter when cursor is out of bounds", () => {
    const c = makeController();
    c.state = { ...c.state, cursor: 5 };
    const state = press(c, "\r", { return: true });
    expect(state.done).toBe(false);
    expect(state.selectedId).toBeNull();
  });

  it("Enter with empty filtered list does nothing", () => {
    const c = makeController();
    for (const ch of "zzz") press(c, ch);
    expect(c.state.rows).toEqual([]);
    const state = press(c, "\r", { return: true });
    expect(state.done).toBe(false);
    expect(state.selectedId).toBeNull();
  });

  it("Enter still works after typing filter characters", () => {
    const c = makeController();
    press(c, "m");
    press(c, "o");
    expect(c.state.query).toBe("mo");
    const state = press(c, "\r", { return: true });
    expect(state.selectedId).toBe("model-a");
  });

  it("Enter is not consumed by filter char check", () => {
    expect(pickerInputFromInk("\r", {}).key.enter).toBe(true);
    expect(pickerInputFromInk("\n", {}).key.enter).toBe(true);
    expect(pickerInputFromInk("\r", {}).ch).toBe("");
    expect(pickerInputFromInk("\n", {}).ch).toBe("");
  });

  it("numeral keys 1-9 work when filter is empty", () => {
    const c = makeController();
    const state = press(c, "2");
    expect(state.done).toBe(true);
    expect(state.selectedId).toBe("model-b");
  });

  it("Enter as LF (\\n) picks model when key.return is false", () => {
    const c = makeController();
    const state = press(c, "\n", { return: false });
    expect(state.done).toBe(true);
    expect(state.selectedId).toBe("model-a");
  });

  it("Esc clears a non-empty filter first, then cancels", () => {
    const c = makeController();
    press(c, "m");
    let state = press(c, "", { escape: true });
    expect(state.query).toBe("");
    expect(state.done).toBe(false);
    state = press(c, "", { escape: true });
    expect(state.done).toBe(true);
    expect(state.cancelled).toBe(true);
  });

  it("Backspace edits the filter and Ctrl-U clears it", () => {
    const c = makeController();
    press(c, "m");
    press(c, "o");
    press(c, "", { backspace: true });
    expect(c.state.query).toBe("m");
    press(c, "u", { ctrl: true });
    expect(c.state.query).toBe("");
    expect(c.state.rows).toHaveLength(3);
  });

  it("Tab completes the highlighted model id", () => {
    const c = makeController();
    press(c, "m");
    press(c, "o");
    const state = press(c, "", { tab: true });
    expect(state.query).toBe("model-a");
    expect(state.rows[0]?.model.id).toBe("model-a");
  });

  it("j/k move while the filter is empty", () => {
    const c = makeController();
    press(c, "j");
    expect(c.state.cursor).toBe(1);
    press(c, "k");
    expect(c.state.cursor).toBe(0);
    expect(c.state.query).toBe("");
  });

  it("invokes onPick/onCancel through the done state", () => {
    const c = makeController();
    const onPick = vi.fn();
    const onCancel = vi.fn();
    const state = press(c, "", { return: true });
    if (state.done) {
      if (state.cancelled) onCancel();
      else if (state.selectedId) onPick(state.selectedId);
    }
    expect(onPick).toHaveBeenCalledWith("model-a");
    expect(onCancel).not.toHaveBeenCalled();
  });
});
