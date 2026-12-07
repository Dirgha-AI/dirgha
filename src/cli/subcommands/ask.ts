/**
 * `dirgha ask "prompt"` — headless one-shot with tools.
 *
 * Semantically equivalent to passing a bare positional prompt to
 * `dirgha` on the command line (handled in main.ts), but spelled
 * explicitly so scripts can be self-documenting and unambiguous. We
 * default `--max-turns` to 30 (v1 parity) and forward everything else
 * through the main agent path.
 *
 * Implementation mirrors main.ts's non-interactive branch — we don't
 * delegate to it because that path lives inside a top-level async
 * `main()` with early exits, which makes it awkward to reuse as a
 * function. Keeping the one-shot pipeline here keeps the subcommand
 * composable and testable.
 *
 * With `--goal --accept "<shell command>"` ask becomes
 * autonomous-until-verified (Antigravity /goal parity): after each agent
 * turn-set the accept command runs in `--cwd`; while it exits non-zero
 * its stdout/stderr are fed back as a new user turn in the same
 * conversation, up to `--max-attempts` (default 3). Exit 0 iff the gate
 * passes; 1 when attempts are exhausted. This mirrors `dirgha verify`'s
 * loop (same shared `runShell` gate runner) but keeps ask's system
 * prompt, mode hooks and `--max-turns` default.
 */

import { stdout, stderr } from "node:process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { parseFlags } from "../flags.js";
import { loadConfig } from "../config.js";
import { ProviderRegistry } from "../../providers/index.js";
import {
  builtInTools,
  createToolExecutor,
  createToolRegistry,
} from "../../tools/index.js";
import { createEventStream } from "../../kernel/event-stream.js";
import { runAgentLoop } from "../../kernel/agent-loop.js";
import { renderStreamingEvents } from "../../tui/renderer.js";
import {
  createHeadlessPermissionEngine,
  HEADLESS_ALLOWED_TOOLS,
} from "../../safety/headless-policy.js";
import { enforceMode } from "../../context/mode-enforcement.js";
import type { Message } from "../../kernel/types.js";
import { modePreamble, type Mode } from "../../context/mode.js";
import type { Subcommand } from "./index.js";
import { style, defaultTheme } from "../../tui/theme.js";
import { runShell } from "./verify.js";
import { loadSoul } from "../../context/soul.js";
import { loadProjectPrimer, composeSystemPrompt } from "../../context/primer.js";
import { ledgerScope, renderLedgerContext } from "../../context/ledger.js";
import { queryKb } from "../../context/kb-query.js";
import { probeGitState, renderGitState } from "../../context/git-state.js";

const DEFAULT_ASK_MAX_TURNS = 30;

const ASK_USAGE =
  'usage: dirgha ask "your prompt" [-m <model>] [-s <system>] [--mode <plan|act|verify|ask>] [--max-turns N] [--cwd <dir>] [--json] [--goal --accept "<shell command>" [--max-attempts N]]\n';

/** Gate outcome produced by the accept command (see verify.ts `runShell`). */
export interface GoalGateResult {
  exit: number;
  stdout: string;
  stderr: string;
}

export interface GoalAttemptRecord {
  attempt: number;
  passed: boolean;
  gateExit: number;
  gateStdout: string;
  gateStderr: string;
}

export interface GoalLoopResult {
  passed: boolean;
  attempts: GoalAttemptRecord[];
}

/**
 * User-turn text fed back to the agent after a failed gate, mirroring
 * verify.ts's retry wording. Bounded to 4000 chars per stream like verify.
 */
export function gateFailureFeedback(gate: GoalGateResult): string {
  return (
    `The acceptance command FAILED (exit ${gate.exit}). ` +
    `stdout:\n${gate.stdout.slice(0, 4000)}\n` +
    `stderr:\n${gate.stderr.slice(0, 4000)}\n` +
    `Use the tools to fix the workspace, then stop. Do not just describe a fix.`
  );
}

/**
 * Pure-ish autonomous-until-verified loop, factored out of `ask --goal`
 * so it can be unit-tested with fake attempt/gate callbacks.
 *
 * Contract: `runAttempt(attempt, feedback)` runs one agent turn-set
 * (`feedback` is null on attempt 1, otherwise the previous gate result
 * the caller should surface to the agent as a new user turn);
 * `runGate(attempt)` then runs the accept command. The loop stops when
 * the gate exits 0, or after `maxAttempts` attempts. `onAttempt`, when
 * given, fires once per attempt after its gate result is known (used by
 * `ask --goal` for human PASS/FAIL lines and `--json` goal_attempt events).
 * Callers validate `maxAttempts >= 1` before calling.
 */
export async function runGoalLoop(opts: {
  maxAttempts: number;
  runAttempt: (
    attempt: number,
    feedback: GoalGateResult | null,
  ) => Promise<unknown>;
  runGate: (attempt: number) => Promise<GoalGateResult>;
  onAttempt?: (record: GoalAttemptRecord) => void | Promise<void>;
}): Promise<GoalLoopResult> {
  const attempts: GoalAttemptRecord[] = [];
  let feedback: GoalGateResult | null = null;
  for (let attempt = 1; attempt <= opts.maxAttempts; attempt++) {
    await opts.runAttempt(attempt, feedback);
    const gate = await opts.runGate(attempt);
    const record: GoalAttemptRecord = {
      attempt,
      passed: gate.exit === 0,
      gateExit: gate.exit,
      gateStdout: gate.stdout,
      gateStderr: gate.stderr,
    };
    attempts.push(record);
    await opts.onAttempt?.(record);
    if (record.passed) {
      return { passed: true, attempts };
    }
    feedback = gate;
  }
  return { passed: false, attempts };
}

async function buildAskSystem(opts: {
  cwd: string;
  mode: Mode;
  userSystem?: string;
  firstTurn?: string;
}): Promise<string> {
  const [soulLoaded, primerLoaded, ledgerCtx] = await Promise.all([
    Promise.resolve(loadSoul()),
    Promise.resolve(loadProjectPrimer(opts.cwd)),
    renderLedgerContext(ledgerScope("default")).catch(() => ""),
  ]);

  let kbCtx: string | undefined;
  if (opts.firstTurn) {
    kbCtx = await queryKb(opts.firstTurn, 5).catch(() => undefined);
  }

  return composeSystemPrompt({
    soul: soulLoaded.text,
    modePreamble: modePreamble(opts.mode),
    primer: primerLoaded.primer,
    ledgerContext: ledgerCtx,
    kbContext: kbCtx,
    gitState: renderGitState(probeGitState(opts.cwd)),
    userSystem: opts.userSystem,
  });
}

export const askSubcommand: Subcommand = {
  name: "ask",
  description: "Headless one-shot agent (with tools, --max-turns 30 default)",
  async run(argv, ctx): Promise<number> {
    const { flags, positionals } = parseFlags(argv);
    // Help first (T-333 pattern): zero side effects — no config load,
    // no provider or filesystem work before this return.
    if (flags.help === true || flags.h === true) {
      stdout.write(ASK_USAGE);
      return 0;
    }
    const goal = flags.goal === true;
    const accept =
      typeof flags.accept === "string"
        ? flags.accept
        : typeof flags.a === "string"
          ? flags.a
          : "";
    // --goal requires an accept gate (verify.ts missing-arg style:
    // usage to stderr, exit 2), checked before any other work.
    if (goal && !accept.trim()) {
      stderr.write(ASK_USAGE);
      return 2;
    }
    const prompt = positionals.join(" ").trim();
    if (!prompt) {
      stderr.write(ASK_USAGE);
      return 1;
    }
    // Honour --cwd so callers can scope tool calls to a specific directory
    // without spawning the whole process under that dir. Falls back to the
    // SubcommandCtx-supplied cwd (which is process.cwd()).
    const cwdFlag = typeof flags.cwd === "string" ? flags.cwd : undefined;
    const cwd = cwdFlag ? resolve(cwdFlag) : ctx.cwd;
    if (cwdFlag && !existsSync(cwd)) {
      stderr.write(`--cwd: directory does not exist: ${cwd}\n`);
      return 1;
    }
    const config = await loadConfig(cwd);
    const { resolveModelAlias } = await import("../../intelligence/prices.js");
    const rawModel =
      typeof flags.model === "string"
        ? flags.model
        : typeof flags.m === "string"
          ? flags.m
          : config.model;
    const model = resolveModelAlias(rawModel);
    const userSystem =
      typeof flags.system === "string"
        ? flags.system
        : typeof flags.s === "string"
          ? flags.s
          : undefined;
    const maxTurns =
      typeof flags["max-turns"] === "string"
        ? Number.parseInt(flags["max-turns"], 10)
        : DEFAULT_ASK_MAX_TURNS;
    const json = flags.json === true;
    // verify.ts flag vocabulary: --max-attempts (alias --retries) and
    // --accept-timeout. Defaults differ by design: ask --goal is
    // autonomous-until-verified, so 3 attempts unless overridden.
    const attemptsRaw =
      typeof flags["max-attempts"] === "string"
        ? flags["max-attempts"]
        : typeof flags.retries === "string"
          ? flags.retries
          : "3";
    const maxAttempts = Number.parseInt(attemptsRaw, 10);
    if (goal && (!Number.isFinite(maxAttempts) || maxAttempts < 1)) {
      stderr.write("--max-attempts must be a positive integer (default 3)\n");
      return 2;
    }
    const acceptTimeoutParsed =
      typeof flags["accept-timeout"] === "string"
        ? Number.parseInt(flags["accept-timeout"], 10)
        : 60_000;
    const acceptTimeoutMs =
      Number.isFinite(acceptTimeoutParsed) && acceptTimeoutParsed > 0
        ? acceptTimeoutParsed
        : 60_000;
    const resolvedMode = (typeof flags.mode === "string" ? flags.mode : "act") as Mode;
    const modeHooks = enforceMode(resolvedMode);
    let system = await buildAskSystem({
      cwd,
      mode: resolvedMode,
      userSystem,
      firstTurn: prompt,
    });
    if (goal) {
      system +=
        `\nYou are completing a goal that will be verified by an automated check after you finish. ` +
        `The check is: \`${accept}\` — when it exits 0, you have succeeded. If it fails, its output ` +
        `will be sent back to you as a new turn; use it to fix the workspace. Aim for the smallest ` +
        `change that passes the check.`;
    }

    const providers = new ProviderRegistry();
    const registry = createToolRegistry(builtInTools);

    // Register `task` tool for sub-agent delegation (same pattern as main.ts).
    const { SubagentDelegator } = await import("../../subagents/delegator.js");
    const { createTaskTool } = await import("../../tools/task.js");
    const taskDelegatorRef: { current: any } = { current: null };
    registry.register(
      createTaskTool({
        delegate: async (req: any) => {
          if (!taskDelegatorRef.current)
            throw new Error("subagent delegator not yet initialised");
          return taskDelegatorRef.current.delegate(req);
        },
      } as any),
    );

    // Headless subcommands bypass main.ts's interactive permission engine.
    // Install the fail-closed Lokahi-backed engine explicitly so secrets,
    // path escapes and destructive shell remain refused in `dirgha ask`.
    const permission = createHeadlessPermissionEngine(cwd, {
      onAdvisory: (msg) => stderr.write(`${msg}\n`),
    });
    const sanitized = registry.sanitize({
      descriptionLimit: 200,
      allowlist: HEADLESS_ALLOWED_TOOLS,
    });
    let messages: Message[] = [];
    if (system) messages.push({ role: "system", content: system });
    messages.push({ role: "user", content: prompt });

    const resolvedProvider = providers.forModel(model);

    if (!goal) {
      const sessionId = randomUUID();
      const events = createEventStream();

      if (json)
        events.subscribe((ev) => {
          stdout.write(`${JSON.stringify(ev)}\n`);
        });
      else
        events.subscribe(
          renderStreamingEvents({ showThinking: config.showThinking }),
        );

      const executor = createToolExecutor({ registry, cwd, sessionId, permission });

      taskDelegatorRef.current = new SubagentDelegator({
        registry,
        providers,
        defaultModel: model,
        cwd,
        parentSessionId: sessionId,
      });

      const result = await runAgentLoop({
        sessionId,
        model,
        messages,
        tools: sanitized.definitions,
        maxTurns,
        provider: resolvedProvider,
        toolExecutor: executor,
        events,
        ...(modeHooks !== undefined ? { hooks: modeHooks } : {}),
      });

      if (!json) stdout.write("\n");
      return result.stopReason === "error" ? 2 : 0;
    }

    // --goal: autonomous-until-verified. Each attempt runs the agent
    // turn-set over the SAME carried conversation (verify.ts pattern),
    // then the accept gate. A gate failure is fed back as a new user
    // turn before the next attempt. JSON convention follows the
    // existing ask/verify paths: agent events stream as NDJSON lines,
    // and each attempt adds one `goal_attempt` NDJSON line plus a final
    // single-line `goal_result` summary (no pretty-printed final object
    // in ask's json path — that is verify-only, and multi-line JSON
    // would break NDJSON consumers).
    const loopResult = await runGoalLoop({
      maxAttempts,
      runAttempt: async (attempt, feedback) => {
        if (feedback) {
          messages.push({ role: "user", content: gateFailureFeedback(feedback) });
        }
        const sessionId = randomUUID();
        const events = createEventStream();
        if (json)
          events.subscribe((ev) => {
            stdout.write(`${JSON.stringify(ev)}\n`);
          });
        else
          events.subscribe(
            renderStreamingEvents({ showThinking: config.showThinking }),
          );
        const executor = createToolExecutor({
          registry,
          cwd,
          sessionId,
          permission,
        });
        taskDelegatorRef.current = new SubagentDelegator({
          registry,
          providers,
          defaultModel: model,
          cwd,
          parentSessionId: sessionId,
        });
        if (!json)
          stdout.write(
            style(
              defaultTheme.accent,
              `\nattempt ${attempt}/${maxAttempts}: ${prompt}\n`,
            ),
          );
        // Gate is authoritative in goal mode (verify parity): an agent
        // error still runs the gate and may retry, instead of aborting.
        const result = await runAgentLoop({
          sessionId,
          model,
          messages,
          tools: sanitized.definitions,
          maxTurns,
          provider: resolvedProvider,
          toolExecutor: executor,
          events,
          ...(modeHooks !== undefined ? { hooks: modeHooks } : {}),
        }).catch((err) => ({
          stopReason: "error" as const,
          messages,
          usage: { inputTokens: 0, outputTokens: 0, cachedTokens: 0, costUsd: 0 },
          turnCount: 0,
          sessionId,
          error: err,
        }));
        messages = result.messages;
        if (!json) {
          stdout.write("\n");
          stdout.write(style(defaultTheme.muted, `agent: ${result.stopReason}\n`));
        }
        return result;
      },
      runGate: () => runShell(accept, cwd, acceptTimeoutMs),
      onAttempt: (record) => {
        if (json) {
          stdout.write(
            `${JSON.stringify({
              type: "goal_attempt",
              attempt: record.attempt,
              maxAttempts,
              accept,
              gateExit: record.gateExit,
              passed: record.passed,
              gateStdout: record.gateStdout.slice(0, 4000),
              gateStderr: record.gateStderr.slice(0, 4000),
            })}\n`,
          );
          return;
        }
        stdout.write(style(defaultTheme.accent, `\nacceptance: ${accept}\n`));
        stdout.write(
          style(
            record.passed ? defaultTheme.success : defaultTheme.danger,
            `${record.passed ? "✓ PASS" : "✗ FAIL"} (exit=${record.gateExit})\n`,
          ),
        );
        if (record.gateStdout.trim())
          stdout.write(`  stdout: ${record.gateStdout.trim().slice(0, 400)}\n`);
        if (record.gateStderr.trim())
          stdout.write(`  stderr: ${record.gateStderr.trim().slice(0, 400)}\n`);
        if (!record.passed && record.attempt < maxAttempts)
          stdout.write(
            style(
              defaultTheme.muted,
              `retrying (${maxAttempts - record.attempt} attempts left)…\n`,
            ),
          );
      },
    });

    if (json) {
      stdout.write(
        `${JSON.stringify({
          type: "goal_result",
          passed: loopResult.passed,
          attempts: loopResult.attempts.length,
          maxAttempts,
          accept,
          results: loopResult.attempts.map((a) => ({
            attempt: a.attempt,
            gateExit: a.gateExit,
            passed: a.passed,
          })),
        })}\n`,
      );
    } else {
      for (const a of loopResult.attempts) {
        stdout.write(
          style(
            a.passed ? defaultTheme.success : defaultTheme.danger,
            `attempt ${a.attempt}/${maxAttempts}: ${a.passed ? "PASS" : "FAIL"} (exit=${a.gateExit})\n`,
          ),
        );
      }
      stdout.write(
        style(
          loopResult.passed ? defaultTheme.success : defaultTheme.danger,
          loopResult.passed
            ? `goal: PASS (${loopResult.attempts.length} attempt(s))\n`
            : `goal: FAILED after ${loopResult.attempts.length} attempt(s)\n`,
        ),
      );
    }
    return loopResult.passed ? 0 : 1;
  },
};
