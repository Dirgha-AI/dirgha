/**
 * Manual `/compact [instructions]` support, shared by the readline REPL and
 * the Ink TUI so both behave identically.
 *
 *   /compact                      preview what would be kept / dropped
 *   /compact preview [text]       same, with extra instructions in mind
 *   /compact run [text]           actually compact (alias: now, go, --yes)
 *   /compact <text>               preview with instructions
 *
 * Compaction is always visible: the resulting history contains a
 * `[Compacted summary of earlier turns]` marker and the session log gets a
 * compaction entry carrying the compacted snapshot, so resume replays the
 * same view the model saw.
 */

import type { Message, Provider } from "../kernel/types.js";
import type { Session } from "./session.js";
import {
  formatCompactionPlan,
  maybeCompact,
  planCompaction,
  type CompactionResult,
} from "./compaction.js";
import {
  createTokenEstimator,
  formatTokenCount,
  type TokenEstimator,
} from "./token-budget.js";

export interface ManualCompactionOptions {
  messages: Message[];
  args?: string[];
  preserveLastTurns: number;
  summarizer: Provider;
  summaryModel: string;
  session?: Session;
  pinned?: (message: Message, index: number) => boolean;
  estimator?: TokenEstimator;
  contextWindow?: number;
}

export interface ManualCompactionOutcome {
  mode: "preview" | "applied" | "noop";
  output: string;
  /** New history after an apply; the original array when previewing. */
  messages: Message[];
  result?: CompactionResult;
}

const APPLY_WORDS = new Set(["run", "now", "go", "apply", "--yes", "-y"]);
const PREVIEW_WORDS = new Set(["preview", "--dry-run", "-n"]);

function parseArgs(args: string[]): {
  mode: "preview" | "apply";
  instructions?: string;
} {
  const [first, ...rest] = args;
  if (first !== undefined && APPLY_WORDS.has(first)) {
    const instructions = rest.join(" ").trim();
    return { mode: "apply", ...(instructions ? { instructions } : {}) };
  }
  if (first !== undefined && PREVIEW_WORDS.has(first)) {
    const instructions = rest.join(" ").trim();
    return { mode: "preview", ...(instructions ? { instructions } : {}) };
  }
  const instructions = args.join(" ").trim();
  return { mode: "preview", ...(instructions ? { instructions } : {}) };
}

function previewOutcome(
  opts: ManualCompactionOptions,
  instructions: string | undefined,
): ManualCompactionOutcome {
  const estimator = opts.estimator ?? createTokenEstimator();
  const plan = planCompaction(opts.messages, {
    preserveLastTurns: opts.preserveLastTurns,
    pinned: opts.pinned,
    estimator,
  });
  const lines = [
    formatCompactionPlan(plan, {
      ...(opts.contextWindow !== undefined
        ? { contextWindow: opts.contextWindow }
        : {}),
    }),
  ];
  if (instructions) lines.push(`Instructions: ${instructions}`);
  lines.push(
    plan.drop.length > 0
      ? `Run /compact run${instructions ? ` ${instructions}` : ""} to apply.`
      : "Nothing is droppable at the current preserve window; increase history or lower compaction.preserveLastTurns.",
  );
  return {
    mode: plan.drop.length > 0 ? "preview" : "noop",
    output: lines.join("\n"),
    messages: opts.messages,
  };
}

export async function runManualCompaction(
  opts: ManualCompactionOptions,
): Promise<ManualCompactionOutcome> {
  const { mode, instructions } = parseArgs(opts.args ?? []);
  if (mode === "preview") return previewOutcome(opts, instructions);

  const estimator = opts.estimator ?? createTokenEstimator();
  const plan = planCompaction(opts.messages, {
    preserveLastTurns: opts.preserveLastTurns,
    pinned: opts.pinned,
    estimator,
  });
  if (plan.drop.length === 0) {
    return {
      mode: "noop",
      output: "Nothing to compact: every message is system, pinned or inside the preserve window.",
      messages: opts.messages,
    };
  }

  const result = await maybeCompact(
    opts.messages,
    {
      // A manual request ignores the automatic threshold.
      triggerTokens: 0,
      preserveLastTurns: opts.preserveLastTurns,
      summarizer: opts.summarizer,
      summaryModel: opts.summaryModel,
      estimator,
      ...(opts.pinned ? { pinned: opts.pinned } : {}),
      ...(instructions ? { instructions } : {}),
    },
    opts.session,
  );

  if (!result.compacted) {
    return {
      mode: "noop",
      output: `Compaction did not produce a summary (kept ${formatTokenCount(result.tokensBefore)} → ${formatTokenCount(result.tokensAfter)} tokens after tool-output truncation). History left unchanged.`,
      messages: opts.messages,
      result,
    };
  }

  const summary =
    result.summary && result.summary.length > 240
      ? `${result.summary.slice(0, 239)}…`
      : result.summary;
  return {
    mode: "applied",
    output: [
      `Compacted: ~${formatTokenCount(result.tokensBefore)} → ~${formatTokenCount(result.tokensAfter)} tokens (dropped ${result.droppedCount ?? 0}, kept ${result.keptCount ?? 0}).`,
      `Marker in transcript: [Compacted summary of earlier turns]`,
      summary ? `Summary: ${summary}` : "",
    ]
      .filter(Boolean)
      .join("\n"),
    messages: result.messages,
    result,
  };
}
