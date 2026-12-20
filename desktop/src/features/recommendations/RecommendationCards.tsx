/**
 * Follow-up prompts after a finished Turn.
 *
 * The row sits above the composer, never over it: it takes no focus until a
 * reader Tab-steps into it, holds no dialog, and its cards are ordinary
 * buttons. Escape dismisses the focused card and hands focus onward, so the
 * keyboard path never dead-ends.
 */

import {
  AlertTriangle,
  ArrowRight,
  Bug,
  FileCode2,
  FileDiff,
  FlaskConical,
  ListChecks,
  RotateCw,
  Sparkles,
  X,
  type LucideIcon,
} from "lucide-react";
import { useEffect, useId, useRef, type KeyboardEvent } from "react";
import { useTranslation } from "react-i18next";

import { FLOATING_REVIEW, NARROW_LAYOUT } from "../../app/layout";
import { useMediaQuery } from "../../app/useMediaQuery";
import styles from "./RecommendationCards.module.css";
import type { Recommendation, RecommendationKind } from "./types";

export interface RecommendationCardsProps {
  recommendations: readonly Recommendation[];
  onAccept(recommendation: Recommendation): void;
  onDismiss(recommendation: Recommendation): void;
  /** While the agent streams there are no follow-ups to offer. */
  busy?: boolean;
}

const ICONS: Record<RecommendationKind, LucideIcon> = {
  "explain-diff": FileDiff,
  "add-tests": FlaskConical,
  "fix-tests": Bug,
  "open-file": FileCode2,
  diagnose: AlertTriangle,
  verify: RotateCw,
  summarize: ListChecks,
  "review-changes": ArrowRight,
  "next-step": Sparkles,
};

type CardLayout = "row" | "wrap" | "stacked";

export function RecommendationCards({
  recommendations,
  onAccept,
  onDismiss,
  busy = false,
}: RecommendationCardsProps) {
  const { t } = useTranslation();
  const labelId = useId();
  const listRef = useRef<HTMLUListElement | null>(null);
  // After a dismissal removes a focused card, focus lands on the card that
  // took its place, or back in the composer when none is left.
  const pendingFocus = useRef<number | null>(null);
  const narrow = useMediaQuery(NARROW_LAYOUT);
  const floating = useMediaQuery(FLOATING_REVIEW);
  const layout: CardLayout = narrow ? "stacked" : floating ? "wrap" : "row";

  useEffect(() => {
    const target = pendingFocus.current;
    if (target === null) return;
    pendingFocus.current = null;
    const buttons = listRef.current?.querySelectorAll<HTMLButtonElement>(
      "[data-accept]",
    );
    if (buttons && buttons.length > 0) {
      buttons[Math.min(target, buttons.length - 1)].focus();
      return;
    }
    // The composer is the row's neighbour and the natural next stop.
    document.getElementById("turn-prompt")?.focus();
  }, [recommendations]);

  if (busy || recommendations.length === 0) return null;

  const focusCard = (index: number) => {
    const buttons = listRef.current?.querySelectorAll<HTMLButtonElement>(
      "[data-accept]",
    );
    if (!buttons || buttons.length === 0) return;
    buttons[Math.max(0, Math.min(index, buttons.length - 1))].focus();
  };

  const handleKeyDown = (
    event: KeyboardEvent<HTMLLIElement>,
    recommendation: Recommendation,
    index: number,
  ) => {
    if (event.key === "ArrowRight" || event.key === "ArrowDown") {
      event.preventDefault();
      focusCard(index + 1);
      return;
    }
    if (event.key === "ArrowLeft" || event.key === "ArrowUp") {
      event.preventDefault();
      focusCard(index - 1);
      return;
    }
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      pendingFocus.current = index;
      onDismiss(recommendation);
    }
  };

  return (
    <section
      className={styles.cards}
      data-layout={layout}
      role="group"
      aria-labelledby={labelId}
    >
      <p className={styles.label} id={labelId}>
        <Sparkles size={11} aria-hidden="true" />
        {t("recommendations.label", "Suggested next steps")}
      </p>
      <ul className={styles.list} ref={listRef}>
        {recommendations.map((recommendation, index) => {
          const Icon = ICONS[recommendation.kind] ?? Sparkles;
          return (
            <li
              key={recommendation.id}
              className={styles.card}
              data-kind={recommendation.kind}
              onKeyDown={(event) =>
                handleKeyDown(event, recommendation, index)
              }
            >
              <button
                type="button"
                className={styles.accept}
                data-accept=""
                aria-label={t(
                  "recommendations.use",
                  "Use suggestion: {{title}}",
                  { title: recommendation.title },
                )}
                onClick={() => onAccept(recommendation)}
              >
                <Icon className={styles.icon} size={13} aria-hidden="true" />
                <span className={styles.title}>{recommendation.title}</span>
              </button>
              <button
                type="button"
                className={styles.dismiss}
                aria-label={t(
                  "recommendations.dismiss",
                  "Dismiss suggestion: {{title}}",
                  { title: recommendation.title },
                )}
                title={t("recommendations.dismissShort", "Dismiss")}
                onClick={() => onDismiss(recommendation)}
              >
                <X size={12} aria-hidden="true" />
              </button>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
