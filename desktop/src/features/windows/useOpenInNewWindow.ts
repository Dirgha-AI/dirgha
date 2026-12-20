/**
 * "Open in new window" controller (DESK-27 follow-up).
 *
 * Wraps the shared WindowLifecycle for the sidebar and command palette: it
 * turns a Session/file target into `lifecycle.open(target)` (so focus dedupe
 * and the 12-window ceiling stay in one place), exposes the single-window
 * reason used to disable entry points on the web build, and keeps a
 * non-blocking notice for every outcome.
 */

import { useCallback, useState } from "react";
import { useTranslation } from "react-i18next";

import type { OpenResult, WindowLifecycle } from "../../app/window/lifecycle";
import type { WindowLayoutView } from "../../app/window/lifecycle";
import { describeTarget, type WindowTarget } from "../../app/window/targets";
import { useWindowLifecycle } from "./useWindowLifecycle";

export type OpenWindowTranslate = (key: string, fallback: string) => string;

/** Human-readable, non-blocking result copy for an open-in-new-window call. */
export function openInNewWindowMessage(
  result: OpenResult,
  target: WindowTarget,
  t: OpenWindowTranslate,
): string {
  const description = describeTarget(target);
  switch (result.kind) {
    case "opened":
      return `${t("windows.openedTarget", "Opened in a new window")}: ${description} (${result.label})`;
    case "focused":
      return `${t("windows.focusedExistingTarget", "Focused the existing window")}: ${description} (${result.label})`;
    case "degraded":
      return `${t("windows.degraded", "This build has one window")}. ${result.reason}`;
    case "limit":
      return `${t("windows.limitReached", "Could not open a new window")}: ${result.reason}`;
    case "invalid":
      return `${t("windows.invalidTarget", "Could not open a new window")}: ${result.reason}`;
    case "failed":
      return `${t("windows.failed", "Could not open a new window")}. ${result.reason}`;
    default:
      return t("windows.failed", "Could not open a new window");
  }
}

/** Null on a multi-window host; otherwise the stated single-window reason. */
export function openInNewWindowDisabledReason(
  view: Pick<WindowLayoutView, "multiWindow" | "multiWindowReason">,
  t: OpenWindowTranslate,
): string | null {
  if (view.multiWindow) return null;
  return (
    view.multiWindowReason ??
    t(
      "windows.singleWindowUnavailable",
      "This build manages a single window.",
    )
  );
}

export interface OpenInNewWindowController {
  multiWindow: boolean;
  disabledReason: string | null;
  notice: string | null;
  pending: boolean;
  dismiss(): void;
  open(target: WindowTarget): Promise<OpenResult>;
  openSession(threadId: string): Promise<OpenResult>;
}

export function useOpenInNewWindow(
  manager?: WindowLifecycle,
): OpenInNewWindowController {
  const { lifecycle, view } = useWindowLifecycle(manager);
  const { t } = useTranslation();
  const [notice, setNotice] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const disabledReason = openInNewWindowDisabledReason(view, t);

  const open = useCallback(
    async (target: WindowTarget): Promise<OpenResult> => {
      setPending(true);
      let result: OpenResult;
      try {
        result = await lifecycle.open(target);
      } catch (error) {
        result = {
          kind: "failed",
          reason:
            error instanceof Error && error.message.length > 0
              ? error.message
              : "The window host failed.",
        };
      }
      setNotice(openInNewWindowMessage(result, target, t));
      setPending(false);
      return result;
    },
    [lifecycle, t],
  );

  const openSession = useCallback(
    (threadId: string): Promise<OpenResult> =>
      open({ kind: "session", id: threadId }),
    [open],
  );

  const dismiss = useCallback(() => setNotice(null), []);

  return {
    multiWindow: view.multiWindow,
    disabledReason,
    notice,
    pending,
    dismiss,
    open,
    openSession,
  };
}
