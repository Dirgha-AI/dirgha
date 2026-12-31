import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { initI18n } from "../../app/i18n";
import { setKeybinding } from "../../app/settings/keybindings";
import { OnboardingLaunchpad } from "./OnboardingLaunchpad";
import { ONBOARDING_STEPS } from "./onboardingChecklist.logic";

initI18n();

afterEach(() => {
  cleanup();
  window.localStorage.clear();
});

describe("OnboardingLaunchpad", () => {
  it("prioritizes opening a project when a model is already configured", () => {
    render(
      <OnboardingLaunchpad
        hasConfiguredModel={true}
        onOpenProject={vi.fn()}
        onConfigureModel={vi.fn()}
        onOpenControlPlane={vi.fn()}
      />,
    );

    const buttons = screen.getAllByRole("button");
    expect(buttons[0]?.textContent).toContain("Open a folder");
    expect(buttons[1]?.textContent).toContain("Set up a model");
  });

  it("prioritizes Set up a model before opening a project when no model is configured", () => {
    const onConfigureModel = vi.fn();
    render(
      <OnboardingLaunchpad
        hasConfiguredModel={false}
        onOpenProject={vi.fn()}
        onConfigureModel={onConfigureModel}
        onOpenControlPlane={vi.fn()}
      />,
    );

    expect(screen.getByRole("heading").textContent).toContain("Connect a model or Ollama");
    const buttons = screen.getAllByRole("button");
    expect(buttons[0]?.textContent).toContain("Set up a model");
    expect(buttons[1]?.textContent).toContain("Open a folder");

    fireEvent.click(buttons[0]!);
    expect(onConfigureModel).toHaveBeenCalledTimes(1);
  });

  it("exposes the open-project binding via aria-keyshortcuts", () => {
    render(
      <OnboardingLaunchpad
        hasConfiguredModel={true}
        onOpenProject={vi.fn()}
        onConfigureModel={vi.fn()}
        onOpenControlPlane={vi.fn()}
      />,
    );

    expect(
      screen
        .getByRole("button", { name: /Open a folder/ })
        .getAttribute("aria-keyshortcuts"),
    ).toBe("Control+Shift+O");
    // Configure model has no keybinding command, so it invents none.
    expect(
      screen
        .getByRole("button", { name: /Set up a model/ })
        .getAttribute("aria-keyshortcuts"),
    ).toBeNull();
  });

  it("reflects a remapped open-project chord in aria-keyshortcuts", () => {
    expect(setKeybinding("action.open-project", "Mod+Alt+O")).toMatchObject({
      ok: true,
    });
    render(
      <OnboardingLaunchpad
        hasConfiguredModel={false}
        onOpenProject={vi.fn()}
        onConfigureModel={vi.fn()}
        onOpenControlPlane={vi.fn()}
      />,
    );

    expect(
      screen
        .getByRole("button", { name: /Open a folder/ })
        .getAttribute("aria-keyshortcuts"),
    ).toBe("Control+Alt+O");
  });

  it("uses the same model-step name as the first-run checklist", () => {
    const action = ONBOARDING_STEPS.find((step) => step.id === "provider-key")?.action;
    render(
      <OnboardingLaunchpad
        hasConfiguredModel={false}
        onOpenProject={vi.fn()}
        onConfigureModel={vi.fn()}
        onOpenControlPlane={vi.fn()}
      />,
    );
    expect(action).toBe("Set up a model");
    expect(screen.getByRole("button", { name: "Set up a model" })).toBeTruthy();
  });
});
