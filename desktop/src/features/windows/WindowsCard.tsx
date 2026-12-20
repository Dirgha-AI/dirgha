/**
 * Windows settings card (DESK-27).
 *
 * Lists the open windows (label, target, focused/unsaved state), raises or
 * closes one, opens a new one, and chooses what happens when the last window
 * closes. The layout is chosen from the viewport width so the same DOM is
 * tested at 320, 768 and 1440. On the web build the platform reports a
 * single window; the card says so instead of showing buttons that cannot
 * work.
 */

import { useState } from "react";
import { useTranslation } from "react-i18next";

import type {
  CloseOutcome,
  OpenResult,
} from "../../app/window/lifecycle";
import { WindowLifecycle } from "../../app/window/lifecycle";
import {
  describeTarget,
  targetKindLabel,
} from "../../app/window/targets";
import { useMediaQuery } from "../../app/useMediaQuery";
import { useWindowLifecycle } from "./useWindowLifecycle";
import styles from "./WindowsCard.module.css";

export type WindowsCardLayout = "compact" | "medium" | "wide";

export interface WindowsCardProps {
  /** Tests inject a manager over a fake platform; the app uses the shared
   * singleton. */
  manager?: WindowLifecycle;
}

const COMPACT_QUERY = "(max-width: 480px)";
const MEDIUM_QUERY = "(max-width: 900px)";

type Translate = (key: string, fallback: string) => string;

function openMessage(result: OpenResult, t: Translate): string {
  switch (result.kind) {
    case "opened":
      return `${t("windows.opened", "New window opened")}: ${result.label}`;
    case "focused":
      return `${t("windows.focused", "Focused the existing window")}: ${result.label}`;
    case "degraded":
      return `${t("windows.degraded", "This build has one window")}. ${result.reason}`;
    case "limit":
      return result.reason;
    case "invalid":
      return result.reason;
    case "failed":
      return `${t("windows.failed", "Could not open a window")}. ${result.reason}`;
    default:
      return t("windows.failed", "Could not open a window");
  }
}

function closeMessage(
  result: CloseOutcome,
  label: string,
  t: Translate,
): string {
  switch (result.kind) {
    case "closed":
      if (result.quit) {
        return t(
          "windows.closedQuit",
          "Closed the last window. Dirgha is quitting.",
        );
      }
      if (result.remaining === 0) {
        return t(
          "windows.closedKeep",
          "Closed the last window. Dirgha keeps running.",
        );
      }
      return `${t("windows.closed", "Window closed")}: ${label}`;
    case "cancelled":
      return t(
        "windows.keptOpen",
        "Kept the window open; its unsaved changes were not discarded.",
      );
    case "unsupported":
      return `${t("windows.cannotClose", "This build cannot close the window")}. ${result.reason}`;
    case "missing":
      return t("windows.missing", "That window is no longer open.");
    default:
      return t("windows.cannotClose", "This build cannot close the window");
  }
}

export function WindowsCard({ manager }: WindowsCardProps) {
  const { lifecycle, view } = useWindowLifecycle(manager);
  const { t } = useTranslation();
  const compact = useMediaQuery(COMPACT_QUERY);
  const medium = useMediaQuery(MEDIUM_QUERY);
  const layout: WindowsCardLayout = compact
    ? "compact"
    : medium
      ? "medium"
      : "wide";
  const [message, setMessage] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const translate: Translate = (key, fallback) => t(key, fallback);

  const run = async (action: () => Promise<void>): Promise<void> => {
    setBusy(true);
    try {
      await action();
    } catch (error) {
      setMessage(
        error instanceof Error
          ? error.message
          : translate("windows.failed", "The window host failed."),
      );
    } finally {
      setBusy(false);
    }
  };

  const openWindow = () =>
    run(async () => {
      const result = await lifecycle.open({ kind: "home" });
      setMessage(openMessage(result, translate));
    });

  const focusWindow = (label: string) =>
    run(async () => {
      const focused = await lifecycle.focus(label);
      setMessage(
        focused
          ? `${translate("windows.focused", "Focused the existing window")}: ${label}`
          : `${translate("windows.focusFailed", "Could not focus the window")}: ${label}`,
      );
    });

  const closeWindow = (label: string) =>
    run(async () => {
      const result = await lifecycle.requestClose(label);
      setMessage(closeMessage(result, label, translate));
    });

  const setBehavior = (behavior: "quit" | "keep") =>
    run(async () => {
      await lifecycle.setBehavior(behavior);
      setMessage(
        behavior === "quit"
          ? translate(
              "windows.behaviorQuitSaved",
              "The last window will quit Dirgha.",
            )
          : translate(
              "windows.behaviorKeepSaved",
              "Dirgha will keep running after the last window closes.",
            ),
      );
    });

  const openCount = view.windows.length;

  return (
    <section
      className={styles.card}
      data-windows-card
      data-layout={layout}
      aria-labelledby="windows-card-title"
    >
      <header className={styles.header}>
        <div className={styles.titleBlock}>
          <h2 id="windows-card-title">
            {t("windows.title", "Windows")}
          </h2>
          <p className={styles.subtitle}>
            {t(
              "windows.subtitle",
              "Each window shows one Session or file. Opening something that " +
                "is already open focuses its window instead of duplicating it.",
            )}
          </p>
        </div>
        <span className={styles.badge} data-count={openCount}>
          {openCount === 1
            ? t("windows.oneOpen", "1 open")
            : `${openCount} ${t("windows.open", "open")}`}
        </span>
      </header>

      {view.multiWindow ? null : (
        <p className={styles.note} role="note">
          {t(
            "windows.singleWindow",
            "This build runs in a single browser window. Window focus and close are handled by the browser.",
          )}
        </p>
      )}

      <ul
        className={styles.list}
        aria-label={t("windows.openList", "Open windows")}
      >
        {view.windows.map((window) => {
          const active = window.label === view.activeLabel;
          return (
            <li
              key={window.label}
              className={styles.row}
              data-window={window.label}
              data-active={active ? "true" : "false"}
              data-unsaved={window.unsaved ? "true" : "false"}
            >
              <div className={styles.identity}>
                <span className={styles.windowLabel}>{window.label}</span>
                <span className={styles.target} title={describeTarget(window.target)}>
                  {describeTarget(window.target)}
                </span>
                <span className={styles.badge}>
                  {targetKindLabel(window.target)}
                </span>
                {active ? (
                  <span className={styles.active} data-active="true">
                    {t("windows.active", "Active")}
                  </span>
                ) : null}
                {window.unsaved ? (
                  <span className={styles.unsaved}>
                    {t("windows.unsaved", "Unsaved changes")}
                  </span>
                ) : null}
              </div>
              <div className={styles.actions}>
                <button
                  type="button"
                  className={styles.action}
                  onClick={() => void focusWindow(window.label)}
                  disabled={busy || !view.multiWindow}
                  title={
                    view.multiWindow
                      ? undefined
                      : t(
                          "windows.focusUnavailable",
                          "The browser owns window focus.",
                        )
                  }
                >
                  {`${t("windows.focus", "Focus")} ${window.label}`}
                </button>
                <button
                  type="button"
                  className={styles.action}
                  data-danger="true"
                  onClick={() => void closeWindow(window.label)}
                  disabled={busy || !view.multiWindow}
                  title={
                    view.multiWindow
                      ? undefined
                      : t(
                          "windows.closeUnavailable",
                          "The browser owns window close.",
                        )
                  }
                >
                  {`${t("windows.close", "Close")} ${window.label}`}
                </button>
              </div>
            </li>
          );
        })}
      </ul>

      {openCount === 0 ? (
        <p className={styles.empty}>
          {t(
            "windows.empty",
            "No windows are open. Opening a window starts a new one.",
          )}
        </p>
      ) : null}

      <div className={styles.footer}>
        <button
          type="button"
          className={styles.primary}
          onClick={() => void openWindow()}
          disabled={busy || !view.multiWindow}
        >
          {t("windows.openNew", "Open a new window")}
        </button>
        <p className={styles.status} role="status" aria-live="polite">
          {message ?? ""}
        </p>
      </div>

      <fieldset className={styles.behavior}>
        <legend>{t("windows.lastWindow", "When the last window closes")}</legend>
        <label className={styles.choice}>
          <input
            type="radio"
            name="last-window-behavior"
            value="quit"
            checked={view.behavior === "quit"}
            disabled={busy || !view.restored}
            onChange={() => void setBehavior("quit")}
          />
          <span>
            <strong>{t("windows.quit", "Quit Dirgha")}</strong>
            <small>
              {t(
                "windows.quitHint",
                "Closing the last window ends the app and its agents.",
              )}
            </small>
          </span>
        </label>
        <label className={styles.choice}>
          <input
            type="radio"
            name="last-window-behavior"
            value="keep"
            checked={view.behavior === "keep"}
            disabled={busy || !view.restored}
            onChange={() => void setBehavior("keep")}
          />
          <span>
            <strong>{t("windows.keep", "Keep Dirgha running")}</strong>
            <small>
              {t(
                "windows.keepHint",
                "Closing the last window keeps running agents and pending approvals alive.",
              )}
            </small>
          </span>
        </label>
      </fieldset>
    </section>
  );
}
