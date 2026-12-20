/**
 * The inline-chat popover: a prompt, the streamed proposal as a line diff,
 * and accept / retry / reject / cancel.
 *
 * It renders over the editor but never edits it. The only write path is the
 * controller's accept, which the host turns into one editor operation. The
 * diff is a preview of the exact text accept would insert, so what the
 * reader judges is what lands.
 */

import { useMemo, type KeyboardEvent, type RefObject } from "react";
import { Check, RotateCcw, Send, Trash2, X } from "lucide-react";
import { useTranslation } from "react-i18next";

import { Dialog } from "../../../components/Dialog";
import { diffLines } from "./lineDiff";
import { editRangeFor } from "./inlineEdit";
import type { InlineChatController, InlineChatState } from "./useInlineChat";
import styles from "./InlineChat.module.css";

export type InlineChatDensity = "compact" | "regular" | "wide";

/**
 * How much of the popover to show for the available width. Compact drops
 * line numbers and the path; wide grows the reading area. The thresholds
 * are about the host pane, not the window.
 */
export function inlineChatDensity(width: number): InlineChatDensity {
  if (width > 0 && width < 480) return "compact";
  if (width >= 1100) return "wide";
  return "regular";
}

export interface InlineChatPopoverProps {
  state: InlineChatState;
  controller: Pick<
    InlineChatController,
    "setPrompt" | "submit" | "retry" | "accept" | "reject" | "close"
  >;
  /** The editor wrapper: a press anywhere in it does not dismiss the popover. */
  anchorRef: RefObject<HTMLElement | null>;
  /** Available width of the host pane, in px (0 when unmeasured). */
  width: number;
  filePath: string;
  keybindingLabel: string;
}

export function InlineChatPopover({
  state,
  controller,
  anchorRef,
  width,
  filePath,
  keybindingLabel,
}: InlineChatPopoverProps) {
  const { t } = useTranslation();
  const density = inlineChatDensity(width);
  const context = state.context;
  const range = context ? editRangeFor(context) : { start: 0, end: 0 };
  const original = context ? context.document.slice(range.start, range.end) : "";
  const anchor = context?.anchor ?? null;
  const anchorStyle = anchor
    ? {
        top: Math.max(6, anchor.top + 8),
        left: Math.max(8, Math.min(anchor.left, Math.max(8, width - 360))),
        right: "auto",
      }
    : undefined;
  const diff = useMemo(
    () => (state.proposal ? diffLines(original, state.proposal) : null),
    [original, state.proposal],
  );

  const onPromptKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.nativeEvent.isComposing) return;
    if (event.key === "Escape") return; // the dialog's Escape layer closes
    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      if (state.phase === "proposed" && (event.metaKey || event.ctrlKey)) {
        controller.accept();
        return;
      }
      if (state.phase !== "streaming") controller.submit();
    }
  };

  const status =
    state.phase === "streaming"
      ? t("inlineChat.generating", "Generating a proposal…")
      : state.phase === "proposed" && diff
        ? t("inlineChat.summary", "{{added}} added, {{removed}} removed", {
            added: diff.added,
            removed: diff.removed,
          })
        : t(
            "inlineChat.hint",
            "Enter sends · Shift+Enter adds a line · Escape cancels",
          );

  return (
    <Dialog
      label={t("inlineChat.label", "Inline chat")}
      className={[
        styles.popover,
        density === "compact"
          ? styles.compact
          : density === "wide"
            ? styles.wide
            : "",
      ].join(" ")}
      dismissOnPressOutside={anchorRef}
      onClose={controller.close}
      style={anchorStyle}
    >
      <header className={styles.header}>
        <span className={styles.title}>
          {t("inlineChat.title", "Inline chat")}
        </span>
        {density === "wide" ? (
          <span className={styles.path} title={filePath}>
            {filePath}
          </span>
        ) : null}
        <kbd className={styles.chord}>{keybindingLabel}</kbd>
      </header>

      <form
        className={styles.promptForm}
        onSubmit={(event) => {
          event.preventDefault();
          if (state.phase !== "streaming") controller.submit();
        }}
      >
        <textarea
          autoFocus
          className={styles.prompt}
          aria-label={t("inlineChat.instruction", "Instruction for the inline edit")}
          placeholder={t(
            "inlineChat.placeholder",
            "Describe the edit…",
          )}
          rows={density === "compact" ? 2 : 3}
          value={state.prompt}
          onChange={(event) => controller.setPrompt(event.target.value)}
          onKeyDown={onPromptKeyDown}
        />
        <button
          type="submit"
          className={styles.send}
          disabled={state.phase === "streaming" || !state.prompt.trim()}
        >
          <Send size={13} aria-hidden="true" />
          {state.phase === "streaming"
            ? t("inlineChat.sending", "Sending")
            : t("inlineChat.send", "Send")}
        </button>
      </form>

      <p className={styles.status} role="status" aria-live="polite">
        {status}
      </p>
      {state.error ? (
        <p className={styles.error} role="alert">
          {state.error}
        </p>
      ) : null}

      {diff ? (
        <section
          className={styles.diff}
          aria-label={t("inlineChat.proposal", "Proposed edit")}
          data-inline-chat-diff=""
        >
          <header className={styles.diffHeader}>
            <span>{t("inlineChat.proposal", "Proposed edit")}</span>
            <span aria-hidden="true">
              +{diff.added} −{diff.removed}
            </span>
          </header>
          <div className={styles.diffBody}>
            {diff.lines.map((line, index) => (
              <div
                key={index}
                className={styles.diffLine}
                data-kind={line.kind}
                data-line={index + 1}
              >
                <span className={styles.srOnly}>
                  {line.kind === "added"
                    ? t("inlineChat.addedLine", "Added line:")
                    : line.kind === "removed"
                      ? t("inlineChat.removedLine", "Removed line:")
                      : t("inlineChat.contextLine", "Unchanged line:")}
                </span>
                {density !== "compact" ? (
                  <>
                    <span className={styles.lineNo} aria-hidden="true" data-line-no="old">
                      {line.oldLine ?? ""}
                    </span>
                    <span className={styles.lineNo} aria-hidden="true" data-line-no="new">
                      {line.newLine ?? ""}
                    </span>
                  </>
                ) : null}
                <span className={styles.marker} aria-hidden="true">
                  {line.kind === "added" ? "+" : line.kind === "removed" ? "−" : " "}
                </span>
                <code className={styles.lineText}>{line.text === "" ? " " : line.text}</code>
              </div>
            ))}
          </div>
          {diff.truncated ? (
            <p className={styles.note}>
              {t(
                "inlineChat.truncated",
                "Preview limited to 400 lines; Accept applies the whole proposal.",
              )}
            </p>
          ) : null}
        </section>
      ) : null}

      <footer className={styles.actions}>
        <button
          type="button"
          className={styles.primary}
          onClick={controller.accept}
          disabled={state.phase !== "proposed"}
        >
          <Check size={13} aria-hidden="true" /> {t("inlineChat.accept", "Accept")}
        </button>
        <button
          type="button"
          onClick={controller.retry}
          disabled={state.phase === "streaming" || !state.prompt.trim()}
        >
          <RotateCcw size={13} aria-hidden="true" /> {t("inlineChat.retry", "Retry")}
        </button>
        <button type="button" onClick={controller.reject}>
          <Trash2 size={13} aria-hidden="true" /> {t("inlineChat.reject", "Reject")}
        </button>
        <button type="button" onClick={controller.close}>
          <X size={13} aria-hidden="true" /> {t("inlineChat.cancel", "Cancel")}
        </button>
      </footer>
    </Dialog>
  );
}
