/**
 * Roving-tablist keyboard contract shared by the desktop `role="tab"` widgets:
 * ArrowRight/ArrowLeft move with wraparound, Home/End jump to the first/last
 * tab. Any other key returns null so the caller leaves the event alone.
 */
export function nextTabIndex(key: string, index: number, count: number): number | null {
  if (count <= 0) return null;
  if (key === "ArrowRight") return (index + 1) % count;
  if (key === "ArrowLeft") return (index - 1 + count) % count;
  if (key === "Home") return 0;
  if (key === "End") return count - 1;
  return null;
}

/**
 * Roving-listbox contract: ArrowDown/ArrowUp move vertically with wraparound,
 * ArrowRight/ArrowLeft and Home/End behave as in `nextTabIndex`.
 */
export function nextListIndex(key: string, index: number, count: number): number | null {
  if (key === "ArrowDown") return nextTabIndex("ArrowRight", index, count);
  if (key === "ArrowUp") return nextTabIndex("ArrowLeft", index, count);
  return nextTabIndex(key, index, count);
}
