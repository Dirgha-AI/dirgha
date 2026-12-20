/**
 * The rendered width of an element, for layout decisions that depend on the
 * host pane rather than the window (the inspector can be narrow on a wide
 * display).
 *
 * ResizeObserver drives live updates; without one (jsdom, older webviews) it
 * reads once and follows window resizes instead. 0 means "not measured yet"
 * and callers keep their regular layout.
 */

import { useEffect, useState, type RefObject } from "react";

export function useElementWidth(ref: RefObject<HTMLElement | null>): number {
  const [width, setWidth] = useState(0);

  useEffect(() => {
    const element = ref.current;
    if (!element) return;
    const read = () => {
      const rect = element.getBoundingClientRect?.();
      setWidth(rect && rect.width > 0 ? rect.width : element.clientWidth);
    };
    read();
    if (typeof ResizeObserver === "undefined") {
      window.addEventListener("resize", read);
      return () => window.removeEventListener("resize", read);
    }
    const observer = new ResizeObserver(read);
    observer.observe(element);
    return () => observer.disconnect();
  }, [ref]);

  return width;
}
