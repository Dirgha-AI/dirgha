import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";
import { useTranslation } from "react-i18next";

import { APPEARANCE_DEFAULTS, CONVERSATION_WIDTH_RANGE } from "../../app/appearance";
import { useAppearance } from "../../app/useAppearance";
import {
  measureColumnWidth,
  percentFromDrag,
  percentFromKey,
  projectPercent,
  SPLITTER_MAX,
  SPLITTER_MIN,
  SPLITTER_STEP,
} from "./conversationWidthResize";
import styles from "./ConversationSplitter.module.css";

/** The two boxes a drag is measured against, taken once at press time. */
interface Measurement {
  renderedWidth: number;
  workspaceWidth: number;
}

interface Drag extends Measurement {
  pointerId: number;
  startX: number;
  startPercent: number;
  preview: number | null;
}

/**
 * Drag handle on the right edge of the conversation column (#151).
 *
 * It edits the preference the settings slider edits. The pointer previews
 * `--conversation-width` as it moves and commits once on release, so a drag
 * costs one localStorage write instead of one per pointermove.
 *
 * Moves are mapped from the column's rendered width, not from where the pointer
 * sits, because 100% is the built-in 820px cap rather than the widest the pane
 * can get — see `conversationWidthResize.ts` for that arithmetic.
 */
export function ConversationSplitter() {
  const { appearance, set, previewConversationWidth } = useAppearance();
  const { t } = useTranslation();
  const handle = useRef<HTMLDivElement>(null);
  const drag = useRef<Drag | null>(null);
  const [dragging, setDragging] = useState(false);
  const [previewPercent, setPreviewPercent] = useState<number | null>(null);
  const [measuredPercent, setMeasuredPercent] = useState<number | null>(null);

  const measure = useCallback((): Measurement | null => {
    const element = handle.current;
    const workspace = element?.parentElement;
    if (!element || !workspace) return null;
    const workspaceBox = workspace.getBoundingClientRect();
    const handleBox = element.getBoundingClientRect();
    return {
      workspaceWidth: workspaceBox.width,
      renderedWidth: measureColumnWidth(workspaceBox, handleBox),
    };
  }, []);

  /** The share the stored preference currently renders as. */
  const currentPercent = useCallback(
    (measured?: Measurement | null) => {
      const box = measured ?? measure();
      return projectPercent(
        appearance.conversationWidth,
        box?.renderedWidth ?? 0,
        box?.workspaceWidth ?? 0,
      );
    },
    [appearance.conversationWidth, measure],
  );

  // A focusable separator is a value-range widget, so aria-valuenow has to be
  // present at all times. At the default cap (100) the stored value is not the
  // share on screen — 100% of a narrow workspace is ~57% of a wide one — so
  // measure the rendered share and refresh it when the workspace changes size.
  useEffect(() => {
    if (appearance.conversationWidth !== APPEARANCE_DEFAULTS.conversationWidth) {
      setMeasuredPercent(null);
      return;
    }
    const update = () => setMeasuredPercent(currentPercent());
    update();
    window.addEventListener("resize", update);
    const workspace = handle.current?.parentElement;
    let observer: ResizeObserver | null = null;
    if (typeof ResizeObserver === "function" && workspace) {
      observer = new ResizeObserver(update);
      observer.observe(workspace);
    }
    return () => {
      window.removeEventListener("resize", update);
      observer?.disconnect();
    };
  }, [appearance.conversationWidth, currentPercent]);

  useEffect(() => {
    if (!dragging) return;

    const move = (event: PointerEvent) => {
      const state = drag.current;
      if (!state || event.pointerId !== state.pointerId) return;
      state.preview = percentFromDrag(
        state.renderedWidth,
        state.workspaceWidth,
        event.clientX - state.startX,
      );
      setPreviewPercent(state.preview);
      previewConversationWidth(state.preview);
    };

    const finish = () => {
      const state = drag.current;
      drag.current = null;
      setDragging(false);
      setPreviewPercent(null);
      if (!state) return;
      if (state.preview === null || state.preview === state.startPercent) {
        // A press that never moved must not rewrite the preference: the default
        // reads as ~57% on a 1440px window, and committing that on a stray click
        // would silently narrow the column.
        previewConversationWidth(null);
        return;
      }
      set("conversationWidth", state.preview);
    };

    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", finish);
    window.addEventListener("pointercancel", finish);
    return () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", finish);
      window.removeEventListener("pointercancel", finish);
    };
  }, [dragging, previewConversationWidth, set]);

  // Switching threads mid-drag unmounts this with a preview still painted.
  useEffect(() => () => previewConversationWidth(null), [previewConversationWidth]);

  const onPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.pointerType === "mouse" && event.button !== 0) return;
    const measured = measure();
    if (!measured) return;
    drag.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startPercent: currentPercent(measured),
      preview: null,
      ...measured,
    };
    // Keep receiving moves once the pointer leaves the 12px strip. jsdom has no
    // pointer capture, hence the guard.
    if (typeof event.currentTarget.setPointerCapture === "function") {
      event.currentTarget.setPointerCapture(event.pointerId);
    }
    event.preventDefault();
    setDragging(true);
  };

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const next = percentFromKey(currentPercent(), event.key, SPLITTER_STEP);
    if (next === null) return;
    event.preventDefault();
    set("conversationWidth", next);
  };

  const onDoubleClick = () => {
    set("conversationWidth", APPEARANCE_DEFAULTS.conversationWidth);
  };

  const storedShare =
    appearance.conversationWidth === APPEARANCE_DEFAULTS.conversationWidth
      ? null
      : appearance.conversationWidth;
  const percent = previewPercent ?? storedShare ?? measuredPercent ?? SPLITTER_MAX;

  return (
    <div
      ref={handle}
      className={styles.splitter}
      data-dragging={dragging}
      role="separator"
      aria-orientation="vertical"
      aria-label={t("thread.splitterLabel", "Adjust conversation width")}
      aria-valuemin={SPLITTER_MIN}
      aria-valuemax={SPLITTER_MAX}
      aria-valuenow={percent}
      aria-valuetext={`${percent}${CONVERSATION_WIDTH_RANGE.unit}`}
      title={t("thread.splitterHint", "Drag to resize · Double-click to reset")}
      tabIndex={0}
      onPointerDown={onPointerDown}
      onKeyDown={onKeyDown}
      onDoubleClick={onDoubleClick}
    />
  );
}
