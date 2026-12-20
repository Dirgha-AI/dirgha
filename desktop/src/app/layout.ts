/**
 * The two widths where the layout changes, written once. App marks the shell
 * with data attributes for them (data-layout, data-review) and the styles key
 * off those attributes rather than repeating the widths in media queries.
 */

/** The narrowest width the shell is laid out for: the web embed floor. */
export const MIN_SHELL_WIDTH = 320;

/** Below this the sidebar is a drawer over the conversation. */
export const NARROW_MAX_WIDTH = 720;

/** Below this the review panel floats over the conversation. */
export const FLOATING_REVIEW_MAX_WIDTH = 1180;

export const NARROW_LAYOUT = `(max-width: ${NARROW_MAX_WIDTH}px)`;

export const FLOATING_REVIEW = `(max-width: ${FLOATING_REVIEW_MAX_WIDTH}px)`;

/**
 * Below this the composer's pending queue stacks its actions under the
 * message instead of beside it, so a 320px window keeps the text readable
 * and every action reachable.
 */
export const COMPOSER_QUEUE_COMPACT_MAX_WIDTH = 560;

export const COMPOSER_QUEUE_COMPACT = `(max-width: ${COMPOSER_QUEUE_COMPACT_MAX_WIDTH}px)`;

export interface ShellLayout {
  narrow: boolean;
  floatingReview: boolean;
}

/** The shell layout at a viewport width, from the same numbers as the media
 * queries above; the native window may not go below its own minimum, but the
 * web shell is laid out from MIN_SHELL_WIDTH. */
export function shellLayoutAt(width: number): ShellLayout {
  return {
    narrow: width <= NARROW_MAX_WIDTH,
    floatingReview: width <= FLOATING_REVIEW_MAX_WIDTH,
  };
}
