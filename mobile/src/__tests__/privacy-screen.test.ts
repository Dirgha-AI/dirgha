import { describe, expect, it, vi } from "vitest";
import {
  PrivacyScreenController,
  unavailablePrivacyScreenAdapter,
  unavailableScreenshotProtectionAdapter,
  type LifecycleState,
  type PrivacyScreenAdapter,
  type PrivacyScreenState,
  type ScreenshotProtectionAdapter,
} from "../security/privacy-screen";

function makeAdapter(options: { supported?: boolean; fail?: boolean; kind?: string } = {}) {
  const calls: boolean[] = [];
  const adapter: PrivacyScreenAdapter = {
    kind: options.kind ?? "test-privacy",
    isSupported: () => options.supported ?? true,
    setPrivacyScreen: async (enabled: boolean) => {
      if (options.fail === true) {
        throw new Error("native bridge rejected");
      }
      calls.push(enabled);
    },
  };
  return { adapter, calls };
}

function makeScreenshotAdapter(options: { supported?: boolean; fail?: boolean } = {}) {
  const calls: boolean[] = [];
  const adapter: ScreenshotProtectionAdapter = {
    kind: "test-screenshot",
    isSupported: () => options.supported ?? true,
    setScreenshotProtection: async (enabled: boolean) => {
      if (options.fail === true) {
        throw new Error("screen capture flag failed");
      }
      calls.push(enabled);
    },
  };
  return { adapter, calls };
}

describe("privacy screen controller", () => {
  it("blurs on inactive and background, and clears on active", async () => {
    const privacy = makeAdapter();
    const screenshot = makeScreenshotAdapter();
    const controller = new PrivacyScreenController({
      privacyScreen: privacy.adapter,
      screenshotProtection: screenshot.adapter,
    });

    expect((await controller.handleLifecycle("inactive")).privacyScreen).toBe("enabled");
    expect((await controller.handleLifecycle("background")).privacyScreen).toBe("enabled");
    expect((await controller.handleLifecycle("active")).privacyScreen).toBe("disabled");
    expect(privacy.calls).toEqual([true, true, false]);
    expect(controller.getState().screenshotProtection).toBe("disabled");
  });

  it("toggles screenshot protection only for sensitive screens", async () => {
    const privacy = makeAdapter();
    const screenshot = makeScreenshotAdapter();
    const controller = new PrivacyScreenController({
      privacyScreen: privacy.adapter,
      screenshotProtection: screenshot.adapter,
    });

    expect((await controller.setSensitiveScreen(true)).screenshotProtection).toBe("enabled");
    expect((await controller.setSensitiveScreen(false)).screenshotProtection).toBe("disabled");
    expect(screenshot.calls).toEqual([true, false]);
  });

  it("keeps screenshot protection independent from lifecycle blur", async () => {
    const privacy = makeAdapter();
    const screenshot = makeScreenshotAdapter();
    const controller = new PrivacyScreenController({
      privacyScreen: privacy.adapter,
      screenshotProtection: screenshot.adapter,
    });
    await controller.setSensitiveScreen(true);
    const state = await controller.handleLifecycle("inactive");
    expect(state.privacyScreen).toBe("enabled");
    expect(state.screenshotProtection).toBe("enabled");
  });

  it("reports unavailable honestly when no native adapters are installed", async () => {
    const controller = new PrivacyScreenController({
      privacyScreen: unavailablePrivacyScreenAdapter,
      screenshotProtection: unavailableScreenshotProtectionAdapter,
    });
    const state = await controller.handleLifecycle("background");
    expect(state.privacyScreen).toBe("unavailable");
    expect(state.screenshotProtection).toBe("unavailable");
    expect(state.reason).toContain("No native privacy-screen adapter");
    expect(unavailablePrivacyScreenAdapter.isSupported()).toBe(false);
    expect(unavailableScreenshotProtectionAdapter.isSupported()).toBe(false);
  });

  it("reports unavailable with a reason when a native adapter throws", async () => {
    const privacy = makeAdapter({ fail: true });
    const screenshot = makeScreenshotAdapter({ fail: true });
    const controller = new PrivacyScreenController({
      privacyScreen: privacy.adapter,
      screenshotProtection: screenshot.adapter,
    });
    const state = await controller.setSensitiveScreen(true);
    expect(state.privacyScreen).toBe("unavailable");
    expect(state.screenshotProtection).toBe("unavailable");
    expect(state.reason).toContain("Screenshot protection failed");
  });

  it("notifies onChange with the full state on each transition", async () => {
    const privacy = makeAdapter();
    const screenshot = makeScreenshotAdapter();
    const observed: PrivacyScreenState[] = [];
    const controller = new PrivacyScreenController({
      privacyScreen: privacy.adapter,
      screenshotProtection: screenshot.adapter,
      onChange: (state) => observed.push(state),
    });
    await controller.handleLifecycle("background");
    await controller.handleLifecycle("active");
    await controller.setSensitiveScreen(true);
    expect(observed.map((state) => [state.lifecycle, state.sensitiveScreen, state.privacyScreen])).toEqual([
      ["background", false, "enabled"],
      ["active", false, "disabled"],
      ["active", true, "disabled"],
    ]);
  });

  it("exports the lifecycle states expected by native listeners", () => {
    const states: LifecycleState[] = ["active", "inactive", "background"];
    expect(states).toHaveLength(3);
    const onChange = vi.fn();
    expect(new PrivacyScreenController({ onChange }).getState().lifecycle).toBe("active");
  });
});
