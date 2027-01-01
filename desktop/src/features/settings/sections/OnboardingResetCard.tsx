import { useState } from "react";
import { useTranslation } from "react-i18next";

import { resetOnboardingState } from "../../onboarding/onboardingChecklist.logic";

/** Fires after the stored checklist is cleared so the app can remount it. */
export const ONBOARDING_RESET_EVENT = "dirgha:onboarding-reset";

export function OnboardingResetCard() {
  const { t } = useTranslation();
  const [reset, setReset] = useState(false);

  const showAgain = () => {
    resetOnboardingState(window.localStorage);
    window.dispatchEvent(new Event(ONBOARDING_RESET_EVENT));
    setReset(true);
  };

  return (
    <div>
      <button type="button" onClick={showAgain}>
        {t("settings.general.showChecklist", "Show setup checklist again")}
      </button>
      {reset ? (
        <small>
          {t(
            "settings.general.showChecklistDone",
            "The setup checklist is shown again.",
          )}
        </small>
      ) : null}
    </div>
  );
}
