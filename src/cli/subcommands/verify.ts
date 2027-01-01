/**
 * `dirgha verify` — run an agent task with a shell-command acceptance
 * gate. The agent runs the goal inside `--cwd`, then we exec the acceptance
 * command in the same directory: exit 0 = pass, any non-zero = fail.
 * Returns 0 only when both the agent loop ends cleanly AND the gate passes.
 *
 * Unlike a plain `ask`, verify is a genuine multi-turn loop:
 *   agent turn(s) -> acceptance command -> (on failure) feed stdout/stderr
 *   back to the model as a new user turn -> retry, up to --max-attempts.
 *
 * Usage:
 *   dirgha verify "<goal>" --accept "<shell command>"
 *                          [-m <model>] [--cwd <dir>] [--max-turns N]
 *                          [--max-attempts N] [--retries N]
 */

import { spawn } from "node:child_process";
import { stdout, stderr } from "node:process";
import { safeEnvironment } from "../../utils/env.js";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { runAgentLoop } from "../../kernel/agent-loop.js";
import { createEventStream } from "../../kernel/event-stream.js";
import type { Message } from "../../kernel/types.js";
import { ProviderRegistry } from "../../providers/index.js";
import {
  builtInTools,
  createToolExecutor,
  createToolRegistry,
} from "../../tools/index.js";
import {
  createHeadlessPermissionEngine,
  HEADLESS_ALLOWED_TOOLS,
  HEADLESS_SHELL_SANDBOX,
} from "../../safety/headless-policy.js";
import { createDefaultGuardDecisionLog, loadGuardSigner } from "../../safety/guard/default-log.js";
import type { GuardReceiptSigner } from "../../safety/guard/decision-receipt.js";
import { renderStreamingEvents } from "../../tui/renderer.js";
import { loadConfig } from "../config.js";
import { parseFlags } from "../flags.js";
import { style, defaultTheme } from "../../tui/theme.js";
import { appendAudit } from "../../audit/writer.js";
import { buildWorkflowPromptSection } from "../../context/workflow-prompt.js";
import {
  buildVerifyAttemptEvidence,
  buildVerifyEvidence,
  emitVerifyEvidenceReceipt,
  type VerifyAttemptEvidence,
  type VerifyEvidence,
} from "../../verify/evidence.js";
import type { CanonicalReceipt } from "../../receipts/schema.js";
import type { Subcommand, SubcommandCtx } from "./index.js";

interface VerifyResult {
  goal: string;
  acceptCmd: string;
  cwd: string;
  agentStopReason: string;
  agentOk: boolean;
  acceptExit: number | null;
  acceptStdout: string;
  acceptStderr: string;
  attempts: number;
  /** Machine-verifiable evidence for every attempt (schema dirgha.verify-evidence/1). */
  evidence: VerifyEvidence;
  /** Signed `verify.attempt` receipt when a local Dirgha ID key exists. */
  receipt?: CanonicalReceipt;
  /** Why the evidence receipt is unsigned, when signing was attempted and failed. */
  receiptError?: string;
}

interface ShellRunResult {
  exit: number | null;
  stdout: string;
  stderr: string;
  /** True only when the acceptance process spawned and exited. */
  ran: boolean;
  timedOut: boolean;
  durationMs: number;
  error?: string;
}

export async function runShell(
  cmd: string,
  cwd: string,
  timeoutMs: number,
): Promise<ShellRunResult> {
  return new Promise((resolvePromise) => {
    const startedAt = Date.now();
    let settled = false;
    const finish = (result: ShellRunResult) => {
      if (settled) return;
      settled = true;
      resolvePromise(result);
    };
    // T-74 (accept): shell: true is intentional - accept commands are
    // developer-supplied shell expressions (pipes, quoting, subshells) that
    // require an interpreter. The developer is the caller and already has a
    // shell in the same directory, so this adds no privilege. The value is a
    // single argument to spawn, never concatenated into a larger command.
    // Pinned by src/__tests__/child-process-shell-budget.test.ts.
    const child = spawn(cmd, {
      shell: true,
      cwd,
      env: safeEnvironment(),
      // Own process group on POSIX so a timed-out acceptance command stops
      // its whole tree instead of leaving grandchildren holding the pipes.
      detached: process.platform !== "win32",
    });
    let out = "";
    let err = "";
    let timedOut = false;
    const killTree = (signal: NodeJS.Signals) => {
      if (process.platform !== "win32" && child.pid !== undefined) {
        try {
          process.kill(-child.pid, signal);
          return;
        } catch {
          /* fall through to the direct child */
        }
      }
      try {
        child.kill(signal);
      } catch {
        /* already gone */
      }
    };
    const t = setTimeout(() => {
      timedOut = true;
      killTree("SIGTERM");
      setTimeout(() => killTree("SIGKILL"), 2000).unref();
    }, timeoutMs);
    child.stdout?.on("data", (d) => {
      out += d.toString("utf8");
    });
    child.stderr?.on("data", (d) => {
      err += d.toString("utf8");
    });
    child.on("error", (error) => {
      clearTimeout(t);
      finish({
        exit: null,
        stdout: out,
        stderr: err,
        ran: false,
        timedOut: false,
        durationMs: Date.now() - startedAt,
        error: error instanceof Error ? error.message : String(error),
      });
    });
    child.on("close", (code) => {
      clearTimeout(t);
      finish({
        exit: timedOut ? 124 : (code ?? 1),
        stdout: out,
        stderr: err,
        ran: true,
        timedOut,
        durationMs: Date.now() - startedAt,
      });
    });
  });
}

export const verifySubcommand: Subcommand = {
  name: "verify",
  description:
    "Run an agent task and gate completion on an acceptance shell command",
  async run(argv, ctx: SubcommandCtx): Promise<number> {
    const { flags, positionals } = parseFlags(argv);
    if (flags.help === true || flags.h === true || argv[0] === "help") {
      stdout.write(
        `usage: dirgha verify "<goal>" --accept "<shell command>" [options]

Runs the goal, then requires the acceptance command to exit 0 before the run
is recorded as a success. On failure the command output is fed back to the
agent and the attempt is retried (up to --max-attempts).

Options:
  -a, --accept <cmd>       Acceptance shell command (required)
  -m, --model <id>         Model id (default from config)
      --cwd <dir>          Working directory for the agent and the command
      --max-turns <n>      Max agent turns per attempt
      --max-attempts <n>   Attempts (default 1)
      --retries <n>        Alias for --max-attempts
      --accept-timeout <ms> Acceptance command timeout in ms (default 60000)
      --json               Emit NDJSON events, then the result JSON
  -h, --help               Show this help

Exit codes: 0 agent finished and acceptance passed, 1 failed, 2 usage error.
`,
      );
      return 0;
    }
    const goal = (positionals[0] ?? "").trim();
    const accept =
      typeof flags.accept === "string"
        ? flags.accept
        : typeof flags.a === "string"
          ? flags.a
          : "";
    if (!goal || !accept) {
      stderr.write(
        'usage: dirgha verify "<goal>" --accept "<shell command>" [--cwd <dir>] [--max-attempts N] [--retries N] [--accept-timeout <ms>] [--json]\n',
      );
      return 2;
    }

    // Honour --cwd so both tool calls and the acceptance command are scoped to
    // the same workspace. Previously verify hard-coded process.cwd() and silently
    // ignored --cwd, so fs_edit on /tmp/test/<file> was refused as an escape.
    const cwdFlag = typeof flags.cwd === "string" ? flags.cwd : undefined;
    const cwd = cwdFlag
      ? resolve(cwdFlag)
      : ctx?.cwd
        ? resolve(ctx.cwd)
        : process.cwd();
    if (cwdFlag && !existsSync(cwd)) {
      stderr.write(`--cwd: directory does not exist: ${cwd}\n`);
      return 2;
    }

    const config = await loadConfig(cwd);
    const { resolveModelAlias } = await import("../../intelligence/prices.js");
    const explicitModel =
      typeof flags.model === "string"
        ? flags.model
        : typeof flags.m === "string"
          ? flags.m
          : undefined;
    let model: string;
    if (explicitModel !== undefined) {
      const { resolveModelFlag } = await import("../model-flag.js");
      const resolved = resolveModelFlag(explicitModel);
      if (resolved.error) {
        stderr.write(`${resolved.error}\n`);
        return 2;
      }
      model = resolved.model;
    } else {
      model = resolveModelAlias(config.model);
    }
    const maxTurns =
      typeof flags["max-turns"] === "string"
        ? Number.parseInt(flags["max-turns"], 10)
        : config.maxTurns;
    const attemptsRaw =
      typeof flags["max-attempts"] === "string"
        ? flags["max-attempts"]
        : typeof flags.retries === "string"
          ? flags.retries
          : "1";
    const maxAttempts = Number.parseInt(attemptsRaw, 10);
    if (!Number.isFinite(maxAttempts) || maxAttempts < 1) {
      stderr.write("--max-attempts must be a positive integer (default 1)\n");
      return 2;
    }
    const acceptTimeoutMs =
      typeof flags["accept-timeout"] === "string"
        ? Number.parseInt(flags["accept-timeout"], 10)
        : 60_000;
    const json = flags.json === true;

    const providers = new ProviderRegistry(
      config.providerTimeoutMs !== undefined
        ? { timeoutMs: config.providerTimeoutMs }
        : {},
    );
    const registry = createToolRegistry(builtInTools);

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

    // Fail-closed headless policy: allowed workspace reads/writes/safe exec,
    // refused secrets, path escapes and destructive shell. Subcommands run
    // before main.ts's interactive engine, so without this there was none.
    const guardLog = createDefaultGuardDecisionLog();
    const permission = createHeadlessPermissionEngine(cwd, {
      onAdvisory: (msg) => stderr.write(`${msg}\n`),
      guardLog,
    });
    // Only advertise the tools the headless policy can actually execute.
    const sanitized = registry.sanitize({
      descriptionLimit: 200,
      allowlist: HEADLESS_ALLOWED_TOOLS,
    });

    // Conversation is carried across attempts so acceptance failures become
    // a real feedback turn instead of restarting from scratch each time.
    const workflow = buildWorkflowPromptSection();
    let messages: Message[] = [
      {
        role: "system",
        content:
          `You are completing a goal that will be verified by an automated check after you finish. ` +
          `Work inside the workspace ${cwd}. Use the provided tools (fs_read, fs_edit, fs_write, ` +
          `fs_ls, search_grep, shell) to make REAL changes to files. Never answer with a Markdown ` +
          `code block describing what should be changed — actually call the tools. ` +
          `The check is: \`${accept}\` — when it exits 0, you have succeeded. ` +
          `Aim for the smallest change that passes the check.` +
          (workflow ? `\n\n${workflow}` : ""),
      },
      { role: "user", content: goal },
    ];

    let lastResult: VerifyResult | null = null;
    const attemptEvidence: VerifyAttemptEvidence[] = [];
    let signer: GuardReceiptSigner | undefined;
    let signerError: string | undefined;
    try {
      signer = loadGuardSigner();
    } catch (err) {
      signerError = err instanceof Error ? err.message : String(err);
    }
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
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
        guardLog,
        executionMode: config.mode ?? "act",
      });

      stdout.write(
        style(
          defaultTheme.accent,
          `\nattempt ${attempt}/${maxAttempts}: ${goal}\n`,
        ),
      );
      const resolvedProvider = providers.forModel(model);
      taskDelegatorRef.current = new SubagentDelegator({
        registry,
        providers,
        defaultModel: model,
        cwd,
        parentSessionId: sessionId,
        sandboxPolicy: HEADLESS_SHELL_SANDBOX,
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
        ...(config.loopGuard && Object.keys(config.loopGuard).length > 0
          ? { loopGuard: config.loopGuard }
          : {}),
      }).catch((err) => ({
        stopReason: "error" as const,
        messages,
        usage: { inputTokens: 0, outputTokens: 0, cachedTokens: 0, costUsd: 0 },
        turnCount: 0,
        sessionId,
        error: err,
      }));

      // Continue the SAME conversation on the next attempt.
      messages = result.messages;

      const agentOk =
        result.stopReason !== "error" && result.stopReason !== "aborted";
      stdout.write("\n");
      stdout.write(style(defaultTheme.muted, `agent: ${result.stopReason}\n`));

      stdout.write(style(defaultTheme.accent, `\nacceptance: ${accept}\n`));
      const accepted = await runShell(accept, cwd, acceptTimeoutMs);
      const passed = accepted.ran && !accepted.timedOut && accepted.exit === 0;
      const attemptRecord = buildVerifyAttemptEvidence({
        attempt,
        sessionId,
        agentStopReason: result.stopReason,
        agentOk,
        acceptCommand: accept,
        acceptExit: accepted.exit,
        ran: accepted.ran,
        timedOut: accepted.timedOut,
        durationMs: accepted.durationMs,
        stdout: accepted.stdout,
        stderr: accepted.stderr,
        ...(accepted.error ? { error: accepted.error } : {}),
      });
      attemptEvidence.push(attemptRecord);
      await appendAudit({
        kind: "verify_attempt",
        actor: sessionId,
        summary: `verify attempt ${attempt}/${maxAttempts} ${attemptRecord.verdict} (exit=${accepted.exit ?? "n/a"})`,
        goal,
        acceptCommand: accept,
        attempt,
        agentStopReason: result.stopReason,
        agentOk,
        acceptExit: accepted.exit,
        ran: accepted.ran,
        timedOut: accepted.timedOut,
        durationMs: accepted.durationMs,
        passed,
        verdict: attemptRecord.verdict,
        stdoutDigest: attemptRecord.stdoutDigest,
        stderrDigest: attemptRecord.stderrDigest,
      });
      stdout.write(
        style(
          passed ? defaultTheme.success : defaultTheme.danger,
          `${passed ? "✓ PASS" : "✗ FAIL"} (exit=${accepted.exit ?? "n/a"}${accepted.timedOut ? ", timed out" : ""})\n`,
        ),
      );
      if (!accepted.ran && accepted.error)
        stdout.write(`  error: ${accepted.error}\n`);
      if (accepted.stdout.trim())
        stdout.write(`  stdout: ${accepted.stdout.trim().slice(0, 400)}\n`);
      if (accepted.stderr.trim())
        stdout.write(`  stderr: ${accepted.stderr.trim().slice(0, 400)}\n`);

      const evidence = buildVerifyEvidence({
        goal,
        acceptCommand: accept,
        cwd,
        attempts: attemptEvidence,
      });
      let receipt: CanonicalReceipt | undefined;
      let receiptError: string | undefined = signerError;
      if (signer) {
        try {
          receipt = emitVerifyEvidenceReceipt({ evidence, signer });
        } catch (err) {
          receiptError = err instanceof Error ? err.message : String(err);
        }
      }
      lastResult = {
        goal,
        acceptCmd: accept,
        cwd,
        agentStopReason: result.stopReason,
        agentOk,
        acceptExit: accepted.exit,
        acceptStdout: accepted.stdout,
        acceptStderr: accepted.stderr,
        attempts: attempt,
        evidence,
        ...(receipt ? { receipt } : {}),
        ...(receiptError ? { receiptError } : {}),
      };

      if (passed) {
        await appendAudit({
          kind: "verify_evidence",
          actor: sessionId,
          summary: `verify passed on attempt ${attempt} (exit 0)`,
          goal,
          acceptCommand: accept,
          verified: evidence.verified,
          outcome: evidence.outcome,
          attempts: attempt,
          ...(receipt ? { receipt } : {}),
          ...(receiptError ? { receiptError } : {}),
        });
        if (json) stdout.write(JSON.stringify(lastResult, null, 2) + "\n");
        return 0;
      }
      if (attempt < maxAttempts) {
        stdout.write(
          style(
            defaultTheme.muted,
            `retrying (${maxAttempts - attempt} attempts left)…\n`,
          ),
        );
        messages.push({
          role: "user",
          content:
            `The acceptance command FAILED (exit ${accepted.exit ?? "n/a"}).\n` +
            `command: ${accept}\n` +
            `stdout:\n${accepted.stdout.slice(0, 4000)}\n` +
            `stderr:\n${accepted.stderr.slice(0, 4000)}\n` +
            `Use the tools to fix the workspace, then stop. Do not just describe a fix.`,
        });
      }
    }

    if (lastResult) {
      await appendAudit({
        kind: "verify_evidence",
        actor: lastResult.evidence.attempts.at(-1)?.sessionId,
        summary: `verify ${lastResult.evidence.outcome} (${lastResult.evidence.reason ?? "acceptance_command_failed"})`,
        goal,
        acceptCommand: accept,
        verified: lastResult.evidence.verified,
        outcome: lastResult.evidence.outcome,
        reason: lastResult.evidence.reason,
        attempts: lastResult.attempts,
        ...(lastResult.receipt ? { receipt: lastResult.receipt } : {}),
        ...(lastResult.receiptError ? { receiptError: lastResult.receiptError } : {}),
      });
    }
    if (json && lastResult)
      stdout.write(JSON.stringify(lastResult, null, 2) + "\n");
    return 1;
  },
};
