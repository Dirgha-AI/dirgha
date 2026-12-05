/**
 * Fleet DAG — sequential agent-to-agent chaining.
 *
 * Usage:
 *   dirgha fleet dag "step1: investigate auth flow" "step2: implement fix based on step1"
 *   dirgha fleet dag "step: draft the patch" 'ask:builder:"what changed and why?"' "step: fold in the reply"
 *
 * Each agent step runs as an independent agent in the same working tree. Step N
 * receives the full transcript of step N-1 as its context so the chain builds
 * cumulatively.
 *
 * An `ask:<session>:"<question>"` step is the one place a DAG talks to a
 * *separate* session. It pauses, sends the question through the durable local
 * mailbox, waits at most `askTimeoutMs` for one reply addressed back to this
 * DAG's session, and continues with that reply as the next step's context.
 * A timeout is a named failure (`DAG-ASK-TIMEOUT`) with `success: false`, not
 * an empty string that looks like a short answer. The question stays in the
 * recipient's inbox, so a late reply is still readable rather than lost.
 */

import { randomUUID } from "node:crypto";
import { createEventStream } from "../kernel/event-stream.js";
import { runAgentLoop } from "../kernel/agent-loop.js";
import type { Message, UsageTotal } from "../kernel/types.js";
import type { ProviderRegistry } from "../providers/index.js";
import type { ToolRegistry } from "../tools/registry.js";
import { createToolExecutor } from "../tools/exec.js";
import type { DirghaConfig } from "../cli/config.js";

export const DAG_ASK_TIMEOUT_MS = 120_000;

export type DagStepKind = "agent" | "ask";

export interface DagStep {
  /** Absent means "agent" so an existing `{ goal }` step keeps working. */
  kind?: DagStepKind;
  /** The agent instruction. Required for an agent step. */
  goal?: string;
  /** The session an ask step sends to. */
  session?: string;
  /** The question an ask step sends. */
  question?: string;
}

export interface DagFailure {
  code: string;
  message: string;
}

/**
 * The slice of the mailbox a DAG needs. Structural, so `state/mailbox.ts`'s
 * `Mailbox` satisfies it and a test can supply a small double.
 */
export interface DagMailboxPort {
  send(input: { from: string; to: string; body: string; id?: string }): {
    id: string;
  };
  wait(
    to: string,
    options: { timeoutMs: number; pollMs?: number },
  ): Promise<{ body: string } | null>;
}

export interface DagStepResult {
  goal: string;
  kind: DagStepKind;
  session?: string;
  stopReason: string;
  output: string;
  usage: UsageTotal;
  messages: Message[];
  failure?: DagFailure;
}

export interface DagResult {
  steps: DagStepResult[];
  usage: UsageTotal;
  success: boolean;
  failure?: DagFailure;
}

export interface DagOptions {
  steps: DagStep[];
  /** Required only if the DAG contains an agent step. */
  config?: DirghaConfig;
  providers?: ProviderRegistry;
  registry?: ToolRegistry;
  cwd: string;
  sessionId?: string;
  maxTurnsPerStep?: number;
  /** Required only if the DAG contains an ask step. */
  mailbox?: DagMailboxPort;
  askTimeoutMs?: number;
  pollMs?: number;
}

export class DagStepParseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DagStepParseError";
  }
}

const ASK_STEP = /^ask:([A-Za-z0-9][A-Za-z0-9._-]{0,127}):"([\s\S]*)"$/i;

/**
 * Parse one CLI step. `ask:<session>:"<question>"` is the only form with
 * structure; everything else is an agent goal, optionally prefixed `step:`.
 * A malformed `ask:` is refused here rather than silently run as a prompt.
 */
export function parseDagStep(spec: string): DagStep {
  const text = String(spec ?? "").trim();
  if (text.toLowerCase().startsWith("ask:")) {
    const match = ASK_STEP.exec(text);
    if (!match) {
      throw new DagStepParseError(
        `an ask step is ask:<session>:"<question>"; got ${JSON.stringify(spec)}`,
      );
    }
    return { kind: "ask", session: match[1], question: match[2] };
  }
  if (text.toLowerCase().startsWith("step:")) {
    return { kind: "agent", goal: text.slice("step:".length).trim() };
  }
  return { kind: "agent", goal: text };
}

export function parseDagSteps(specs: string[]): DagStep[] {
  return specs.map(parseDagStep);
}

function zeroUsage(): UsageTotal {
  return { inputTokens: 0, outputTokens: 0, cachedTokens: 0, costUsd: 0 };
}

function failureStep(
  step: DagStep,
  failure: DagFailure,
): DagStepResult {
  const kind: DagStepKind = step.kind === "ask" ? "ask" : "agent";
  return {
    goal: kind === "ask" ? `ask:${step.session ?? "?"}` : (step.goal ?? ""),
    kind,
    ...(step.session ? { session: step.session } : {}),
    stopReason: failure.code.toLowerCase().replace(/^dag-/, "").replace(/-/g, "_"),
    output: "",
    usage: zeroUsage(),
    messages: [],
    failure,
  };
}

export async function runDag(opts: DagOptions): Promise<DagResult> {
  const sessionId = opts.sessionId ?? randomUUID();
  const maxTurns = Math.max(1, opts.maxTurnsPerStep ?? 8);
  const askTimeoutMs = Math.max(1, opts.askTimeoutMs ?? DAG_ASK_TIMEOUT_MS);
  const total = zeroUsage();
  const stepResults: DagStepResult[] = [];
  let cumulativeContext = "";

  const stop = (failure: DagFailure, step?: DagStepResult): DagResult => {
    if (step) stepResults.push(step);
    return { steps: stepResults, usage: total, success: false, failure };
  };

  for (let i = 0; i < opts.steps.length; i++) {
    const step = opts.steps[i];
    const kind: DagStepKind = step.kind === "ask" ? "ask" : "agent";

    if (kind === "ask") {
      const target = String(step.session ?? "").trim();
      const question = String(step.question ?? "").trim();
      if (!target || !question) {
        return stop(
          {
            code: "DAG-ASK-INVALID",
            message: "an ask step needs a session and a non-empty question",
          },
          failureStep(step, {
            code: "DAG-ASK-INVALID",
            message: "an ask step needs a session and a non-empty question",
          }),
        );
      }
      if (!opts.mailbox) {
        const failure = {
          code: "DAG-ASK-NO-MAILBOX",
          message: "an ask step needs a mailbox; none was supplied",
        };
        return stop(failure, failureStep(step, failure));
      }

      let messageId: string;
      try {
        const sent = opts.mailbox.send({
          from: sessionId,
          to: target,
          body: question,
        });
        messageId = sent.id;
      } catch (error) {
        const failure = {
          code: "DAG-ASK-SEND-REFUSED",
          message: `the question to ${target} was refused: ${
            error instanceof Error ? error.message : String(error)
          }`,
        };
        return stop(failure, failureStep(step, failure));
      }

      let reply: { body: string } | null = null;
      try {
        reply = await opts.mailbox.wait(sessionId, {
          timeoutMs: askTimeoutMs,
          ...(opts.pollMs !== undefined ? { pollMs: opts.pollMs } : {}),
        });
      } catch (error) {
        const failure = {
          code: "DAG-ASK-WAIT-FAILED",
          message: `waiting for a reply from ${target} failed: ${
            error instanceof Error ? error.message : String(error)
          }`,
        };
        return stop(failure, failureStep(step, failure));
      }

      if (!reply) {
        const failure = {
          code: "DAG-ASK-TIMEOUT",
          message: `no reply to ${messageId} from ${target} within ${askTimeoutMs}ms; the question stays in its inbox`,
        };
        const result = failureStep(step, failure);
        result.stopReason = "ask_timeout";
        return stop(failure, result);
      }

      cumulativeContext = `Reply from ${target}:\n${reply.body}`;
      stepResults.push({
        goal: `ask:${target}`,
        kind: "ask",
        session: target,
        stopReason: "ask_reply",
        output: cumulativeContext,
        usage: zeroUsage(),
        messages: [],
      });
      continue;
    }

    if (!opts.providers || !opts.registry || !opts.config) {
      const failure = {
        code: "DAG-CONFIG-MISSING",
        message:
          "an agent step needs a config, a provider registry and a tool registry",
      };
      return stop(failure, failureStep(step, failure));
    }

    const goal = String(step.goal ?? "").trim();
    if (!goal) {
      const failure = {
        code: "DAG-STEP-INVALID",
        message: "an agent step needs a non-empty goal",
      };
      return stop(failure, failureStep(step, failure));
    }

    const events = createEventStream();
    const executor = createToolExecutor({
      registry: opts.registry,
      cwd: opts.cwd,
      sessionId,
    });
    const sanitized = opts.registry.sanitize({ descriptionLimit: 200 });
    const provider = opts.providers.forModel(opts.config.model);

    const messages: Message[] = [];
    const prompt =
      cumulativeContext.length > 0
        ? `Previous step result:\n${cumulativeContext}\n\nNext step: ${goal}`
        : goal;
    messages.push({ role: "user", content: prompt });

    let output = "";
    events.subscribe((ev) => {
      if (ev.type === "text_delta") output += ev.delta;
    });

    const result = await runAgentLoop({
      sessionId,
      model: opts.config.model,
      messages,
      tools: sanitized.definitions,
      maxTurns,
      provider,
      toolExecutor: executor,
      events,
    });

    cumulativeContext =
      output || `[Step ${i + 1} completed with no text output]`;
    total.inputTokens += result.usage.inputTokens;
    total.outputTokens += result.usage.outputTokens;
    total.cachedTokens += result.usage.cachedTokens;
    total.costUsd += result.usage.costUsd;

    stepResults.push({
      goal,
      kind: "agent",
      stopReason: result.stopReason,
      output:
        cumulativeContext.length > 2000
          ? cumulativeContext.slice(0, 2000) + "..."
          : cumulativeContext,
      usage: result.usage,
      messages: result.messages,
    });

    if (result.stopReason === "error") {
      return {
        steps: stepResults,
        usage: total,
        success: false,
        failure: {
          code: "DAG-STEP-ERROR",
          message: `agent step ${i + 1} stopped with an error`,
        },
      };
    }
  }

  return { steps: stepResults, usage: total, success: true };
}
