/**
 * Hunk review loop: consumes an injectable key stream and drives a
 * HunkReviewSession until the user applies or quits.
 *
 * The loop is terminal-agnostic. Tests pass `ArrayKeyInput`; the CLI
 * passes raw stdin. Rendering goes through an injected writer so output
 * can be captured deterministically.
 */

import { decodeReviewKey, REVIEW_HELP, type KeyInput } from "./keys.js";
import { renderReview, type RenderReviewOptions } from "./render.js";
import type { HunkReviewSession } from "./session.js";

export interface ReviewIO {
  write(text: string): void;
}

export interface RunHunkReviewOptions extends RenderReviewOptions {
  /** Render the first frame before reading keys (default true). */
  initialRender?: boolean;
}

export interface ReviewLoopResult {
  status: "apply" | "quit";
  /** Number of key chunks consumed. */
  keys: number;
}

export async function runHunkReview(
  session: HunkReviewSession,
  input: KeyInput,
  io: ReviewIO,
  opts: RunHunkReviewOptions = {},
): Promise<ReviewLoopResult> {
  if (opts.initialRender !== false) {
    io.write(renderReview(session, opts));
  }
  let keys = 0;
  for (;;) {
    const chunk = await input.next();
    if (chunk === null) return { status: "quit", keys };
    keys++;
    const key = decodeReviewKey(chunk);
    switch (key) {
      case "up":
        session.move(-1);
        break;
      case "down":
        session.move(1);
        break;
      case "top":
        session.moveTo(0);
        break;
      case "bottom":
        session.moveTo(session.length - 1);
        break;
      case "accept":
        session.accept();
        break;
      case "reject":
        session.reject();
        break;
      case "reset":
        session.reset();
        break;
      case "accept-all":
        session.acceptAll();
        break;
      case "reject-all":
        session.rejectAll();
        break;
      case "help":
        io.write(` ${REVIEW_HELP}\n`);
        continue;
      case "apply":
        return { status: "apply", keys };
      case "quit":
        return { status: "quit", keys };
      default:
        continue;
    }
    io.write(renderReview(session, opts));
  }
}
