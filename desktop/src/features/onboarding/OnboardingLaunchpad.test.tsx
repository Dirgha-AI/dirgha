import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { initI18n } from "../../app/i18n";
import { OnboardingLaunchpad } from "./OnboardingLaunchpad";

initI18n();

afterEach(cleanup);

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
    expect(buttons[0]?.textContent).toContain("Open project folder");
    expect(buttons[1]?.textContent).toContain("Configure model / Ollama");
  });

  it("prioritizes Configure model / Ollama before opening a project when no model is configured", () => {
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
    expect(buttons[0]?.textContent).toContain("Configure model / Ollama");
    expect(buttons[1]?.textContent).toContain("Open project folder");

    fireEvent.click(buttons[0]!);
    expect(onConfigureModel).toHaveBeenCalledTimes(1);
  });
});
