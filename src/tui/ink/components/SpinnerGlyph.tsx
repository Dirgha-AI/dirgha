/**
 * Self-contained spinner glyph component.
 *
 * All instances share a single module-level interval (one per process)
 * so invisible or off-screen instances do not waste CPU on redundant timers.
 * A global frame counter increments each tick; each component subscribes
 * and gates rendering on its `isActive` prop.
 *
 * The interval is torn down and recreated on terminal resize so the tick
 * rate adapts to the new terminal size (mobile rotation, window resize).
 *
 * Usage:
 *   <SpinnerGlyph isActive={busy} />
 */

import * as React from "react";
import { Text } from "ink";
import { SPINNER_FRAMES } from "../spinner-context.js";
import { spinnerIntervalMs } from "../is-small-terminal.js";
import { isPlainMode, isReducedMotion } from "../../plain.js";
import { useAnimations } from "../motion-context.js";

let _globalFrame = 0;
let _globalInterval: ReturnType<typeof setInterval> | null = null;
const _subscribers = new Set<() => void>();

function startGlobalInterval(): void {
  if (_globalInterval !== null) return;
  _globalInterval = setInterval(() => {
    _globalFrame = (_globalFrame + 1) % SPINNER_FRAMES.length;
    for (const notify of _subscribers) notify();
  }, spinnerIntervalMs());
}

function stopGlobalInterval(): void {
  if (_globalInterval === null) return;
  clearInterval(_globalInterval);
  _globalInterval = null;
}

// Restart the interval at the new rate when terminal size changes.
if (typeof process !== "undefined" && process.stdout) {
  process.stdout.on("resize", () => {
    if (_globalInterval !== null) {
      clearInterval(_globalInterval);
      _globalInterval = null;
      if (_subscribers.size > 0) startGlobalInterval();
    }
  });
}

export interface SpinnerGlyphProps {
  isActive: boolean;
  color?: string;
  bold?: boolean;
}

export function SpinnerGlyph({
  isActive,
  color,
  bold,
}: SpinnerGlyphProps): React.JSX.Element {
  const [, setTick] = React.useState(0);
  const plain = isPlainMode();
  const reducedMotion = isReducedMotion();
  const animations = useAnimations();

  React.useEffect(() => {
    // Reduced motion / plain mode / disabled animations: never start the timer.
    if (plain || reducedMotion || !isActive || !animations) return;
    function notify() {
      setTick((n) => n + 1);
    }
    _subscribers.add(notify);
    startGlobalInterval();
    return () => {
      _subscribers.delete(notify);
      if (_subscribers.size === 0) stopGlobalInterval();
    };
  }, [isActive, animations]);

  // Reduced motion: freeze on the first frame and keep zero timers alive.
  const frame = animations ? _globalFrame : 0;

  // Plain mode: no spinner glyph at all (linear text only). Reduced
  // motion: a static ASCII ellipsis, no frame animation.
  if (plain) return <Text> </Text>;
  if (reducedMotion) {
    return <Text color={color} bold={bold}>{isActive ? "..." : " "}</Text>;
  }

  return (
    <Text color={color} bold={bold}>
      {isActive
        ? (SPINNER_FRAMES[frame] ?? SPINNER_FRAMES[0])
        : SPINNER_FRAMES[0]}
    </Text>
  );
}

/** Test-only: number of active spinner subscribers (0 when reduced motion). */
export function _spinnerSubscriberCountForTests(): number {
  return _subscribers.size;
}
