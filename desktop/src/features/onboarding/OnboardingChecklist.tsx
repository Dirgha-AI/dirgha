import { Check, ChevronRight } from "lucide-react";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";

import {
  ONBOARDING_STEPS,
  type OnboardingSignals,
  type OnboardingState,
  type OnboardingStepId,
  type OnboardingStorage,
  isChecklistDismissed,
  loadOnboardingState,
  mergeOnboardingSignals,
  onboardingProgress,
  saveOnboardingState,
  skipOnboarding,
} from "./onboardingChecklist.logic";
import styles from "./OnboardingChecklist.module.css";

export interface OnboardingChecklistProps {
  /** Injectable for tests; defaults to the window's localStorage. */
  storage?: OnboardingStorage | null;
  /** Live app state; true marks that step done and persists it. */
  signals?: OnboardingSignals;
  onConfigureProvider?(): void;
  onChooseWorkspace?(): void;
  onComposeFirstMessage?(): void;
  onDismiss?(): void;
}

function browserStorage(): OnboardingStorage | null {
  try {
    return typeof window === "undefined" ? null : window.localStorage;
  } catch {
    return null;
  }
}

export function OnboardingChecklist({
  storage,
  signals = {},
  onConfigureProvider,
  onChooseWorkspace,
  onComposeFirstMessage,
  onDismiss,
}: OnboardingChecklistProps) {
  const { t } = useTranslation();
  const [state, setState] = useState<OnboardingState>(() =>
    loadOnboardingState(storage === undefined ? browserStorage() : storage),
  );

  const resolvedStorage = storage === undefined ? browserStorage() : storage;

  // Live signals (a key was saved, a folder opened, a Turn sent) complete
  // steps and persist them, so a restart resumes with the same progress.
  useEffect(() => {
    setState((previous) => {
      const next = mergeOnboardingSignals(previous, signals);
      if (next !== previous) saveOnboardingState(resolvedStorage, next);
      return next;
    });
  }, [signals, resolvedStorage]);

  const progress = onboardingProgress(state);
  if (isChecklistDismissed(state)) return null;

  const actions: Record<OnboardingStepId, (() => void) | undefined> = {
    "provider-key": onConfigureProvider,
    workspace: onChooseWorkspace,
    "first-message": onComposeFirstMessage,
  };

  const skip = () => {
    setState((previous) => {
      const next = skipOnboarding(previous);
      saveOnboardingState(resolvedStorage, next);
      return next;
    });
    onDismiss?.();
  };

  return (
    <section
      className={styles.checklist}
      aria-label={t("onboarding.checklist.label", "Getting started")}
    >
      <header className={styles.header}>
        <div>
          <p className={styles.eyebrow}>
            {t("onboarding.checklist.eyebrow", "First run")}
          </p>
          <h2>{t("onboarding.checklist.title", "Get to your first Turn")}</h2>
        </div>
        <span className={styles.count}>
          {t("onboarding.checklist.count", "{{done}} of {{total}}", {
            done: progress.completed,
            total: progress.total,
          })}
        </span>
      </header>
      <div
        className={styles.track}
        role="progressbar"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={progress.percent}
        aria-label={t("onboarding.checklist.progress", "Onboarding progress")}
      >
        <span className={styles.fill} style={{ width: `${progress.percent}%` }} />
      </div>
      <ol className={styles.steps}>
        {ONBOARDING_STEPS.map((step, index) => {
          const done = state.completed.includes(step.id);
          const action = actions[step.id];
          return (
            <li
              key={step.id}
              className={styles.step}
              data-done={done ? "true" : "false"}
            >
              <span className={styles.marker} aria-hidden="true">
                {done ? <Check size={14} /> : index + 1}
              </span>
              <div className={styles.copy}>
                <strong>{t(step.title)}</strong>
                <span>{t(step.body)}</span>
              </div>
              {done ? (
                <span className={styles.doneLabel}>
                  {t("onboarding.checklist.done", "Done")}
                </span>
              ) : (
                <button
                  className={styles.action}
                  type="button"
                  onClick={action}
                  disabled={!action}
                  aria-label={`${t(step.action)}: ${t(step.title)}`}
                >
                  {t(step.action)}
                  <ChevronRight size={14} />
                </button>
              )}
            </li>
          );
        })}
      </ol>
      <footer className={styles.footer}>
        <button className={styles.skip} type="button" onClick={skip}>
          {t("onboarding.checklist.skip", "Skip for now")}
        </button>
      </footer>
    </section>
  );
}
