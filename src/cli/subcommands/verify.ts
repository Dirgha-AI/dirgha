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
} from "../../safety/headless-policy.js";
import { renderStreamingEvents } from "../../tui/renderer.js";
import { loadConfig } from "../config.js";
import { parseFlags } from "../flags.js";
import { style, defaultTheme } from "../../tui/theme.js";
import type { Subcommand, SubcommandCtx } from "./index.js";

interface VerifyResult {
  goal: string;
  acceptCmd: string;
  cwd: string;
  agentStopReason: string;
  agentOk: boolean;
  acceptExit: number;
  acceptStdout: string;
  acceptStderr: string;
  attempts: number;
}

export interface ShellResult {
  exit: number;
  stdout: string;
  stderr: string;
}

/**
 * Shared shell runner for developer-supplied acceptance commands.
 * Exported so `dirgha ask --goal` (ask.ts) gates on the exact same
 * spawn semantics instead of copying the helper — see the T-74 note
 * inside: this is the only unconditional `shell: true` site.
 */
export async function runShell(
  cmd: string,
  cwd: string,
  timeoutMs: number,
): Promise<ShellResult> {
  return new Promise((resolvePromise) => {
    // T-74 (accept): shell: true is intentional - accept commands are
    // developer-supplied shell expressions (pipes, quoting, subshells) that
    // require an interpreter. The developer is the caller and already has a
    // shell in the same directory, so this adds no privilege. The value is a
    // single argument to spawn, never concatenated into a larger command.
    // Pinned by src/__tests__/child-process-shell-budget.test.ts.
    const child = spawn(cmd, { shell: true, cwd, env: safeEnvironment() });
    let out = "";
    let err = "";
    let killed = false;
    const t = setTimeout(() => {
      killed = true;
      child.kill("SIGTERM");
    }, timeoutMs);
    child.stdout.on("data", (d) => {
      out += d.toString("utf8");
    });
    child.stderr.on("data", (d) => {
      err += d.toString("utf8");
    });
    child.on("close", (code) => {
      clearTimeout(t);
      resolvePromise({ exit: killed ? 124 : (code ?? 1), stdout: out, stderr: err });
    });
  });
}

export const verifySubcommand: Subcommand = {
  name: "verify",
  description:
    "Run an agent task and gate completion on an acceptance shell command",
  async run(argv, ctx: SubcommandCtx): Promise<number> {
    const { flags, positionals } = parseFlags(argv);
    if (flags.help === true || flags.h === true) {
      stdout.write(
        'usage: dirgha verify "<goal>" --accept "<shell command>" [--cwd <dir>] [--max-attempts N]\n',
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
        'usage: dirgha verify "<goal>" --accept "<shell command>" [--cwd <dir>] [--max-attempts N]\n',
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
    const rawModel =
      typeof flags.model === "string"
        ? flags.model
        : typeof flags.m === "string"
          ? flags.m
          : config.model;
    const model = resolveModelAlias(rawModel);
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

    const providers = new ProviderRegistry();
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
    const permission = createHeadlessPermissionEngine(cwd, {
      onAdvisory: (msg) => stderr.write(`${msg}\n`),
    });
    // Only advertise the tools the headless policy can actually execute.
    const sanitized = registry.sanitize({
      descriptionLimit: 200,
      allowlist: HEADLESS_ALLOWED_TOOLS,
    });

    // Conversation is carried across attempts so acceptance failures become
    // a real feedback turn instead of restarting from scratch each time.
    let messages: Message[] = [
      {
        role: "system",
        content:
          `You are completing a goal that will be verified by an automated check after you finish. ` +
          `Work inside the workspace ${cwd}. Use the provided tools (fs_read, fs_edit, fs_write, ` +
          `fs_ls, search_grep, shell) to make REAL changes to files. Never answer with a Markdown ` +
          `code block describing what should be changed — actually call the tools. ` +
          `The check is: \`${accept}\` — when it exits 0, you have succeeded. ` +
          `Aim for the smallest change that passes the check.`,
      },
      { role: "user", content: goal },
    ];

    let lastResult: VerifyResult | null = null;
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
      const passed = accepted.exit === 0;
      stdout.write(
        style(
          passed ? defaultTheme.success : defaultTheme.danger,
          `${passed ? "✓ PASS" : "✗ FAIL"} (exit=${accepted.exit})\n`,
        ),
      );
      if (accepted.stdout.trim())
        stdout.write(`  stdout: ${accepted.stdout.trim().slice(0, 400)}\n`);
      if (accepted.stderr.trim())
        stdout.write(`  stderr: ${accepted.stderr.trim().slice(0, 400)}\n`);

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
      };

      if (passed) {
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
            `The acceptance command FAILED (exit ${accepted.exit}). ` +
            `stdout:\n${accepted.stdout.slice(0, 4000)}\n` +
            `stderr:\n${accepted.stderr.slice(0, 4000)}\n` +
            `Use the tools to fix the workspace, then stop. Do not just describe a fix.`,
        });
      }
    }

    if (json && lastResult)
      stdout.write(JSON.stringify(lastResult, null, 2) + "\n");
    return 1;
  },
};
