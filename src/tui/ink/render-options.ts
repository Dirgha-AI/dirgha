/**
 * Ink render options shared by the production TUI and the render tests.
 *
 * Kept in its own module so tests can import the options without pulling in
 * the stdout-patching side effects of the ink/index entry point.
 *
 * - `incrementalRendering`: Ink's diff renderer (log-update.js
 *   `createIncremental`) writes only the lines that changed since the last
 *   frame instead of erasing and repainting the whole live block.
 * - `maxFps: 60`: token-delta state updates are coalesced and painted at
 *   most once per ~16 ms frame.
 * - `exitOnCtrlC: false`: main.ts owns SIGINT handling.
 */
export const INK_RENDER_OPTIONS = {
  exitOnCtrlC: false,
  incrementalRendering: true,
  maxFps: 60,
} as const;
