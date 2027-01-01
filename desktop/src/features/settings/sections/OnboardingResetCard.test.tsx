import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";

import { initI18n } from "../../../app/i18n";
import { ONBOARDING_STATE_KEY } from "../../onboarding/onboardingChecklist.logic";
import {
  ONBOARDING_RESET_EVENT,
  OnboardingResetCard,
} from "./OnboardingResetCard";

initI18n();

afterEach(() => {
  cleanup();
  window.localStorage.clear();
});

describe("OnboardingResetCard", () => {
  it("clears a skipped checklist and asks the app to show it again", () => {
    window.localStorage.setItem(
      ONBOARDING_STATE_KEY,
      JSON.stringify({ version: 1, completed: [], skipped: true }),
    );
    let resets = 0;
    const listener = () => {
      resets += 1;
    };
    window.addEventListener(ONBOARDING_RESET_EVENT, listener);
    try {
      render(<OnboardingResetCard />);
      fireEvent.click(
        screen.getByRole("button", { name: "Show setup checklist again" }),
      );
      expect(window.localStorage.getItem(ONBOARDING_STATE_KEY)).toBeNull();
      expect(resets).toBe(1);
    } finally {
      window.removeEventListener(ONBOARDING_RESET_EVENT, listener);
    }
  });
});
