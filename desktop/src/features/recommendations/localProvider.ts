/**
 * Deterministic local follow-up rules.
 *
 * Production ships these rules and makes no network call, no model call and
 * no file read: everything is derived from the finished Turn's own transcript.
 * The rules are ordered by what a reader most likely wants next after that
 * particular shape of answer, and always offer between two and four cards.
 */

import {
  MAX_RECOMMENDATIONS,
  type Recommendation,
  type RecommendationContext,
  type RecommendationProvider,
} from "./types";

function abortError(): Error {
  const error = new Error("recommendation request aborted");
  error.name = "AbortError";
  return error;
}

function inlineCode(value: string): string {
  return value.replace(/`/g, "").trim();
}

function card(
  context: RecommendationContext,
  kind: Recommendation["kind"],
  title: string,
  prompt: string,
  path?: string,
): Recommendation {
  return {
    id: path ? `${context.turnId}:${kind}:${path}` : `${context.turnId}:${kind}`,
    kind,
    title,
    prompt,
    ...(path ? { path } : {}),
  };
}

function explainDiff(context: RecommendationContext): Recommendation {
  return card(
    context,
    "explain-diff",
    "Explain the diff",
    "Explain the changes you just made: what changed in each file and why.",
  );
}

function addTests(context: RecommendationContext): Recommendation {
  return card(
    context,
    "add-tests",
    "Add tests",
    "Add focused tests that cover the changes you just made, then run them.",
  );
}

function fixTests(context: RecommendationContext): Recommendation {
  return card(
    context,
    "fix-tests",
    "Fix the failing tests",
    "The tests failed. Diagnose the failures, fix the cause, and run the suite again.",
  );
}

function openFile(
  context: RecommendationContext,
  path: string,
): Recommendation {
  return card(
    context,
    "open-file",
    "Open changed file",
    `Open \`${inlineCode(path)}\` and walk me through the change there.`,
    path,
  );
}

function diagnose(context: RecommendationContext): Recommendation {
  return card(
    context,
    "diagnose",
    "Diagnose the failure",
    "The last Turn did not finish cleanly. Diagnose the cause and propose the smallest safe fix.",
  );
}

function verify(context: RecommendationContext): Recommendation {
  const command = context.lastCommand
    ? `Run \`${inlineCode(context.lastCommand)}\` again`
    : "Run the last check again";
  return card(
    context,
    "verify",
    "Re-run the last check",
    `${command} and report whether the result changed.`,
  );
}

function summarize(context: RecommendationContext): Recommendation {
  return card(
    context,
    "summarize",
    "Summarize the outcome",
    "Summarize what you changed, what you verified, and what is still open.",
  );
}

function reviewChanges(context: RecommendationContext): Recommendation {
  return card(
    context,
    "review-changes",
    "What should I review?",
    "Which of these changes should I review first, and what should I check in each?",
  );
}

function nextStep(context: RecommendationContext): Recommendation {
  return card(
    context,
    "next-step",
    "What should I do next?",
    "What is the next concrete step for this task?",
  );
}

/**
 * The cards for one context, most useful first. Always two to four: a Turn
 * with nothing to say about it still gets "summarize" and "what next", and a
 * very rich Turn is cut at four so the composer stays reachable.
 */
export function recommendationsForContext(
  context: RecommendationContext,
): Recommendation[] {
  const candidates: Recommendation[] = [];
  const offer = (recommendation: Recommendation) => {
    if (
      !candidates.some((candidate) => candidate.kind === recommendation.kind)
    ) {
      candidates.push(recommendation);
    }
  };

  if (context.failed || context.status === "failed") {
    offer(diagnose(context));
  }
  if (context.testOutcome === "failed") offer(fixTests(context));
  if (context.changedFiles.length > 0 && context.testOutcome === null) {
    offer(addTests(context));
  }
  if (context.changedFiles.length > 0 || context.hasDiff) {
    offer(explainDiff(context));
  }
  const mostRecentChange = context.changedFiles.at(-1);
  if (mostRecentChange) offer(openFile(context, mostRecentChange));
  if (
    context.lastCommand &&
    context.changedFiles.length === 0 &&
    context.testOutcome === null &&
    !context.failed
  ) {
    offer(verify(context));
  }
  offer(summarize(context));
  if (context.changedFiles.length > 0) offer(reviewChanges(context));
  // Two cards is the floor: a single card reads as a command, not a choice.
  if (candidates.length < 2) offer(nextStep(context));

  return candidates.slice(0, MAX_RECOMMENDATIONS);
}

/** The default provider: local rules, no network, deterministic. */
export function createLocalRecommendationProvider(): RecommendationProvider {
  return {
    async recommend({ context, signal }) {
      if (signal?.aborted) throw abortError();
      const cards = recommendationsForContext(context);
      if (signal?.aborted) throw abortError();
      return cards;
    },
  };
}
