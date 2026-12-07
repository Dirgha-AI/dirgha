import { afterEach, describe, expect, it, vi } from "vitest";
import { isMacPlatform, modKey, shiftKey } from "./modKey";

function setPlatform(platform: string): void {
  Object.defineProperty(navigator, "platform", { value: platform, configurable: true });
  Object.defineProperty(navigator, "userAgentData", {
    value: { platform },
    configurable: true,
  });
}

afterEach(() => {
  vi.unstubAllGlobals();
  setPlatform("");
});

describe("modKey", () => {
  it("uses ⌘ on macOS", () => {
    setPlatform("MacIntel");
    expect(isMacPlatform()).toBe(true);
    expect(modKey()).toBe("⌘");
    expect(shiftKey()).toBe("⇧");
  });

  it("uses Ctrl+/Shift+ on Windows and Linux", () => {
    setPlatform("Win32");
    expect(modKey()).toBe("Ctrl+");
    expect(shiftKey()).toBe("Shift+");
    setPlatform("Linux x86_64");
    expect(modKey()).toBe("Ctrl+");
  });
});
