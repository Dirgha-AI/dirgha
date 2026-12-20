/**
 * Open-in-new-window controller (DESK-27 follow-up): a file target goes
 * through the shared lifecycle manager's `open(target)`, and repeating the
 * same file target focuses the existing window instead of creating a
 * duplicate.
 */

import { act, renderHook, waitFor } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { initI18n, __setLocaleForTests } from "../../app/i18n";
import { WindowLifecycle } from "../../app/window/lifecycle";
import type {
  WindowCapabilities,
  WindowOpenOutcome,
  WindowOpenSpec,
  WindowPlatform,
} from "../../app/window/platform";
import type { DisplayInfo, StateStore } from "../../app/window/types";
import { useOpenInNewWindow } from "./useOpenInNewWindow";

initI18n();
__setLocaleForTests("en");

const NOW = "2026-12-20T10:00:00.000Z";
const primary: DisplayInfo = {
  id: "primary",
  workArea: { x: 0, y: 0, width: 1920, height: 1080 },
};

class FakePlatform implements WindowPlatform {
  readonly openCalls: WindowOpenSpec[] = [];
  readonly focusCalls: string[] = [];
  capabilities(): WindowCapabilities {
    return { multiWindow: true, reason: null };
  }
  async listDisplays() {
    return [primary];
  }
  async openWindow(spec: WindowOpenSpec): Promise<WindowOpenOutcome> {
    this.openCalls.push(spec);
    return { label: spec.label, created: true, reason: null };
  }
  async focusWindow(label: string) {
    this.focusCalls.push(label);
    return true;
  }
  async closeWindow() {
    return true;
  }
  async confirmDiscard() {
    return true;
  }
  async quit() {}
}

function memoryStore(): StateStore {
  const values = new Map<string, string>();
  return {
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => void values.set(key, value),
    removeItem: (key) => void values.delete(key),
  };
}

describe("useOpenInNewWindow file target", () => {
  it("opens a file target and dedupes a repeat to focus", async () => {
    const platform = new FakePlatform();
    const manager = new WindowLifecycle(platform, memoryStore(), {
      now: () => NOW,
    });
    await manager.ensureRestored();
    const { result } = renderHook(() => useOpenInNewWindow(manager));
    await waitFor(() => expect(result.current.disabledReason).toBeNull());

    let first: Awaited<ReturnType<typeof result.current.open>> | undefined;
    await act(async () => {
      first = await result.current.open({ kind: "file", path: "/work/notes.md" });
    });
    expect(first).toEqual({ kind: "opened", label: "win-2" });

    let second: Awaited<ReturnType<typeof result.current.open>> | undefined;
    await act(async () => {
      second = await result.current.open({ kind: "file", path: "/work/notes.md" });
    });
    expect(second).toEqual({ kind: "focused", label: "win-2" });
    expect(platform.openCalls.map((call) => call.target)).toEqual([
      { kind: "home" },
      { kind: "file", path: "/work/notes.md" },
    ]);
    expect(platform.focusCalls).toEqual(["win-2"]);
  });
});
