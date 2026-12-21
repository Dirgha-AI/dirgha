/**
 * The picker's tooltip advertises the chord that actually cycles the
 * transcript. That chord is a preference, so these tests cover the default, a
 * remap made before the picker mounts, a remap made while it is mounted, the
 * macOS glyph form, and a translated locale — the last one because the label
 * must come from the binding, never from a catalog string that pins a key.
 */

import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { initI18n, __setLocaleForTests } from "../../app/i18n";
import {
  writeSetting,
  __resetSettingsStoreForTests,
} from "../../app/settings/store";
import { TranscriptModePicker } from "./TranscriptModePicker";

function setPlatform(platform: string): void {
  Object.defineProperty(navigator, "platform", {
    value: platform,
    configurable: true,
  });
  Object.defineProperty(navigator, "userAgentData", {
    value: { platform },
    configurable: true,
  });
}

function mount() {
  const onChange = vi.fn();
  const view = render(
    <TranscriptModePicker mode="normal" onChange={onChange} />,
  );
  const label = view.container.querySelector("label");
  const select = view.container.querySelector("select");
  if (!label || !select) throw new Error("picker did not render");
  return { ...view, onChange, label, select };
}

function titleOf(label: Element): string | null {
  return label.getAttribute("title");
}

beforeEach(async () => {
  window.localStorage.clear();
  setPlatform("Win32");
  initI18n();
  await __setLocaleForTests("en");
});

afterEach(() => {
  cleanup();
  __resetSettingsStoreForTests();
  window.localStorage.clear();
  setPlatform("");
});

describe("TranscriptModePicker", () => {
  it("advertises the command's default chord", () => {
    const { label } = mount();
    expect(titleOf(label)).toBe("Transcript detail · Ctrl+O");
  });

  it("exposes the cycle binding via aria-keyshortcuts", () => {
    const { select } = mount();
    expect(select.getAttribute("aria-keyshortcuts")).toBe("Control+O");
  });

  it("follows a chord remapped in Settings", () => {
    // Mod+Shift+T is free: the catalogue's own defaults and every other
    // binding in this file would win a collision and fall back to Ctrl+O.
    writeSetting("keybindings.map", {
      "view.transcript-cycle": "Mod+Shift+T",
    });
    const { label, select } = mount();
    expect(titleOf(label)).toBe("Transcript detail · Ctrl+Shift+T");
    expect(select.getAttribute("aria-keyshortcuts")).toBe("Control+Shift+T");
  });

  it("updates the hint when the chord is remapped while mounted", () => {
    const { label, select } = mount();
    expect(titleOf(label)).toBe("Transcript detail · Ctrl+O");
    expect(select.getAttribute("aria-keyshortcuts")).toBe("Control+O");

    act(() => {
      writeSetting("keybindings.map", {
        "view.transcript-cycle": "Mod+Alt+O",
      });
    });

    expect(titleOf(label)).toBe("Transcript detail · Ctrl+Alt+O");
    expect(select.getAttribute("aria-keyshortcuts")).toBe("Control+Alt+O");
  });

  it("renders the macOS glyphs on a Mac", () => {
    setPlatform("MacIntel");
    writeSetting("keybindings.map", {
      "view.transcript-cycle": "Mod+Shift+T",
    });
    const { label, select } = mount();
    expect(titleOf(label)).toBe("Transcript detail · ⌘⇧T");
    // Mod becomes Meta in ARIA syntax on macOS.
    expect(select.getAttribute("aria-keyshortcuts")).toBe("Meta+Shift+T");
  });

  it("keeps the translated label but shows the effective chord", async () => {
    await __setLocaleForTests("zh-CN");
    writeSetting("keybindings.map", {
      "view.transcript-cycle": "Mod+Shift+T",
    });
    const { label } = mount();
    // The translated noun, then the real chord — never a key from the catalog.
    expect(titleOf(label)).toBe("对话详细程度 · Ctrl+Shift+T");
  });

  it("still reports the chosen mode", () => {
    const { onChange, select } = mount();
    fireEvent.change(select, { target: { value: "verbose" } });
    expect(onChange).toHaveBeenCalledWith("verbose");
  });
});
