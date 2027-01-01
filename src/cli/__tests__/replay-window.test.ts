import { describe, expect, it } from "vitest";

import { applyReplayWindow } from "../replay-window.js";

const history = [{ role: "user" }, { role: "assistant" }, { role: "user" }, { role: "assistant" }];

describe("applyReplayWindow", () => {
  it("replays the whole history by default", () => {
    expect(applyReplayWindow(history)).toEqual(history);
  });

  it("drops all saved history with --no-replay", () => {
    expect(applyReplayWindow(history, { noReplay: true })).toEqual([]);
  });

  it("keeps only the last N messages with --replay-limit", () => {
    expect(applyReplayWindow(history, { limit: 2 })).toEqual(history.slice(-2));
    expect(applyReplayWindow(history, { limit: 0 })).toEqual([]);
    expect(applyReplayWindow(history, { limit: 10 })).toEqual(history);
  });
});
