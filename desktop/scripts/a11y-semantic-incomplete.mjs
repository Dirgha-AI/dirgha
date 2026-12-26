/**
 * Count axe findings which are neither a decided violation nor an unresolved
 * colour-contrast background. These require a markup fix, not contrast review.
 */
export function countSemanticIncomplete(incomplete) {
  return incomplete
    .filter((entry) => entry.id !== "color-contrast")
    .reduce((count, entry) => count + entry.nodes.length, 0);
}
