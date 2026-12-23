/**
 * Resize replay hook.
 *
 * In the default scrollback mode the terminal keeps prior `<Static>`
 * output when the window resizes, so re-emitting it would duplicate the
 * transcript. In alternate-buffer mode there is no native scrollback to
 * preserve prior output, so on any dimension change we briefly empty and
 * restore the committed transcript item list; Ink's `<Static>` then
 * re-emits the prior output at the new width.
 */

import * as React from "react";

export interface ResizeReplayState<T = unknown> {
  replayEpoch: number;
  replayCount: number;
  lastWidth: number;
  lastRows: number;
  /** Committed items to pass to `<Static>` (temporarily emptied on replay). */
  items: T[];
}

export function useResizeReplay<T>(
  stdout: { columns?: number; rows?: number; on?: Function; off?: Function } | undefined,
  items: T[],
  alternateBuffer = false,
): ResizeReplayState<T> {
  const initialWidth = stdout?.columns ?? 80;
  const initialRows = stdout?.rows ?? 24;
  const widthRef = React.useRef(initialWidth);
  const rowsRef = React.useRef(initialRows);
  const itemsRef = React.useRef(items);
  itemsRef.current = items;
  const [replayEpoch, setReplayEpoch] = React.useState(0);
  const [replayCount, setReplayCount] = React.useState(0);
  const [replayItems, setReplayItems] = React.useState<T[]>(items);
  const replayClearedRef = React.useRef(false);

  // Keep the rendered list in sync with newly committed items.
  React.useEffect(() => {
    setReplayItems(items);
  }, [items]);

  React.useEffect(() => {
    if (!stdout || typeof stdout.on !== "function") return;
    const onResize = (): void => {
      const cols = stdout.columns ?? widthRef.current;
      const rows = stdout.rows ?? rowsRef.current;
      const alternateChanged =
        alternateBuffer &&
        (cols !== widthRef.current || rows !== rowsRef.current);
      widthRef.current = cols;
      rowsRef.current = rows;
      if (alternateChanged) {
        setReplayEpoch((n) => n + 1);
        setReplayCount((n) => n + 1);
      }
    };
    stdout.on("resize", onResize);
    return () => {
      if (typeof stdout.off === "function") stdout.off("resize", onResize);
    };
  }, [stdout, alternateBuffer]);

  // Two-step replay: empty first so Ink's Static index resets to 0, then
  // restore so it re-renders every committed item as static output.
  //
  // The restore waits for the emptied list to be committed (a separate effect
  // after the render with an empty list) instead of using a timer. A timer can
  // fire before React commits the empty render under load, batching both state
  // updates into one render so Static's index never resets and no replay is
  // emitted.
  React.useEffect(() => {
    if (replayEpoch === 0) return;
    if (itemsRef.current.length === 0) return;
    replayClearedRef.current = true;
    setReplayItems([]);
  }, [replayEpoch]);

  React.useEffect(() => {
    if (!replayClearedRef.current) return;
    if (replayItems.length !== 0) return;
    replayClearedRef.current = false;
    setReplayItems(itemsRef.current);
  }, [replayEpoch, replayItems]);

  return {
    replayEpoch,
    replayCount,
    lastWidth: widthRef.current,
    lastRows: rowsRef.current,
    items: replayItems,
  };
}
