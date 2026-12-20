import { describe, expect, it } from "vitest";
import { describeDictationState, renderDictationControl } from "./views";
import type { DictationState } from "./dictation";

function state(patch: Partial<DictationState> = {}): DictationState {
  return {
    phase: "idle",
    permission: "prompt",
    transcript: "",
    holding: false,
    ...patch,
  };
}

describe("describeDictationState", () => {
  it("describes idle as a hold-to-talk control", () => {
    const description = describeDictationState(state());
    expect(description.label).toBe("Start dictation");
    expect(description.pressed).toBe(false);
    expect(description.disabled).toBe(false);
    expect(description.hint).toMatch(/hold/i);
  });

  it("marks listening as pressed and announces the transcript", () => {
    const description = describeDictationState(
      state({ phase: "listening", holding: true, transcript: "hello" }),
    );
    expect(description.label).toBe("Stop dictation");
    expect(description.pressed).toBe(true);
    expect(description.liveMessage).toContain("hello");
  });

  it("explains denied access without disabling the field", () => {
    const description = describeDictationState(state({ phase: "denied", permission: "denied" }));
    expect(description.tone).toBe("denied");
    expect(description.hint).toMatch(/keyboard microphone/i);
    expect(description.disabled).toBe(false);
  });

  it("explains offline and unavailable states", () => {
    const offline = describeDictationState(state({ phase: "offline" }));
    expect(offline.tone).toBe("offline");
    expect(offline.liveMessage).toMatch(/offline/i);

    const unavailable = describeDictationState(state({ phase: "unavailable" }));
    expect(unavailable.tone).toBe("unavailable");
    expect(unavailable.disabled).toBe(true);
  });
});

describe("renderDictationControl", () => {
  it("renders an accessible button with a described-by hint and live region", () => {
    const control = renderDictationControl(document, state({ phase: "listening", holding: true }));
    expect(control.button.tagName).toBe("BUTTON");
    expect(control.button.getAttribute("aria-pressed")).toBe("true");
    expect(control.button.getAttribute("aria-label")).toBe("Stop dictation");
    expect(control.button.getAttribute("aria-describedby")).toBe(control.hint.id);
    expect(control.hint.id).toBe("dictation-hint");
    expect(control.live.getAttribute("aria-live")).toBe("polite");
    expect(control.live.getAttribute("role")).toBe("status");
    expect(control.root.dataset.tone).toBe("listening");
  });

  it("disables the control only when speech is unavailable", () => {
    const denied = renderDictationControl(document, state({ phase: "denied" }));
    expect(denied.button.disabled).toBe(false);
    const unavailable = renderDictationControl(document, state({ phase: "unavailable" }));
    expect(unavailable.button.disabled).toBe(true);
  });

  it("honours a custom id prefix for multiple controls", () => {
    const control = renderDictationControl(document, state(), { idPrefix: "composer-mic" });
    expect(control.hint.id).toBe("composer-mic-hint");
    expect(control.button.getAttribute("aria-describedby")).toBe("composer-mic-hint");
  });
});
