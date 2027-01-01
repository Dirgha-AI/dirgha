/**
 * `dirgha run "<prompt>"` — headless one-shot agent with a stable machine
 * contract.
 *
 * Output formats:
 *   --output-format text          plain assistant text (default)
 *   --output-format json          one schema-validated result document
 *   --output-format stream-json   schema-validated JSONL event stream
 *   --json                        alias for --output-format stream-json
 *
 * Exit codes: 0 ok · 2 usage · 3 run/provider failure · 4 fail-closed hook
 * blocked · 75 max turns. See docs/CLI-HOOKS-HEADLESS.md.
 */

import { stdout, stderr } from "node:process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { parseFlags } from "../flags.js";
import { loadConfig } from "../config.js";
import { MODES, type Mode } from "../../context/mode.js";
import type { Subcommand } from "./index.js";
import {
  RUN_EXIT_USAGE,
  createReadlineFooter,
  runHeadless,
  runInteractiveLoop,
  writeRunFailure,
} from "../headless-run.js";
import type { RunOutputFormat } from "../run-stream.js";
import {
  parseLoopGuardFlags,
  parseProviderTimeoutFlag,
} from "../headless-options.js";
import { hasDuplicateRunMaxWallClock, parseRunMaxWallClockMs } from "../run-stop.js";
import {
  continuityFlagError,
  continuityRequested,
  resolveContinuity,
  type ContinuityFlags,
} from "../session-continuity.js";
import { loadJsonSchemaArgument } from "../json-schema.js";
import {
  parseStreamJsonInput,
  readStreamText,
} from "../stream-json-input.js";
import type { Message } from "../../kernel/types.js";
import type { AgentProfile } from "../../agents/definitions.js";
import { loadFileAttachments, withAttachments } from "../run-attachments.js";
import { reportAttachFailure, resolveAttachTarget, runAttached } from "../run-attach.js";
import { loadCustomCommands, renderCommandPrompt } from "../../agents/commands.js";

export const RUN_USAGE = [
  'usage: dirgha run "<prompt>" [options]',
  "  --output-format <text|json|stream-json>  Output format (default: text)",
  "  --json                                   Alias for --output-format stream-json",
  "  -m, --model <id>                         Model id (default from config)",
  "  -s, --system <text>                      Extra system prompt",
  "  --max-turns <n>                          Max agent turns",
  "  --mode <plan|act|yolo|verify|ask>        Execution mode (default: act)",
  "  --cwd <dir>                              Workspace directory for tools",
  "  --max-identical-refusals <n>             Loop guard: identical failing calls before abort (default 6)",
  "  --max-identical-errors <n>               Loop guard: identical error text before abort (default 6)",
  "  --max-repeated-tool-calls <n>            Loop guard: identical tool calls before abort (default 8)",
  "  --max-identical-content-repeats <n>      Loop guard: identical error content before abort (default 6)",
  "  --max-turns-without-progress <n>         Loop guard: unchanged assistant output turns (default 3)",
  "  --max-no-progress-turns <n>              Loop guard: turns with no successful tool call (default 6)",
  "  --provider-timeout-ms <ms>               Provider request timeout in milliseconds",
  "  --max-wall-clock-ms <ms>                  Stop the entire run after this wall-clock budget",
  "  --json-schema <schema|file>              Require the final output to be JSON matching this schema",
  "  --input-format <text|stream-json>        Read prompts from stdin as JSONL records (default: text)",
  "  --no-mcp                                 Do not load configured MCP servers",
  "  --continue                               Continue the most recently saved session",
  "  --session <id>                           Continue a saved session by id",
  "  --fork                                   Continue in a new session seeded from that history",
  "  --title <text>                           Name the saved session for later resume",
  "  -f, --file <path>                        Attach a text file to the prompt (repeatable)",
  "  --attach <url|host:port>                 Send the prompt to a running `dirgha server` instead of running locally",
  "  --port <n>                               With --attach or alone: control-plane port (default host 127.0.0.1)",
  "  --token <t>                              Bearer token for --attach (default: local service descriptor)",
  "  -u, --username <name>                    Basic-auth user for --attach",
  "  -p, --password <pass>                    Basic-auth password for --attach",
  "  --reasoning <off|low|medium|high>        Reasoning effort for thinking models",
  "  --thinking                               Show the model's thinking blocks when it emits them",
  "  --agent <name>                           Run as a named agent (tools, prompt, model)",
  "  -i, --interactive                        Keep a footer prompt open: each line continues the session",
  "  --command <name> [args...]               Run a saved command from .dirgha/commands",
  "",
  "Environment:",
  "  DIRGHA_PROVIDER_TIMEOUT_MS               Default provider request timeout in milliseconds",
  "  DIRGHA_TOOL_DISTILL_DISABLE=1            Keep full tool output (no distillation)",
  "  DIRGHA_TOOL_DISTILL_MAX_CHARS            Distill tool output longer than this (default 20000)",
  "  DIRGHA_TOOL_DISTILL_HEAD_CHARS           Head kept when distilling (default 6000)",
  "  DIRGHA_TOOL_DISTILL_TAIL_CHARS           Tail kept when distilling (default 2000)",
].join("\n");

function parseFormat(
  flags: Record<string, string | boolean>,
): RunOutputFormat | undefined {
  const raw =
    flags["output-format"] !== undefined
      ? flags["output-format"]
      : flags.format !== undefined
        ? flags.format
        : flags.json === true
          ? "stream-json"
          : "text";
  if (raw === "text" || raw === "json" || raw === "stream-json") {
    return raw;
  }
  return undefined;
}

export const runSubcommand: Subcommand = {
  name: "run",
  description:
    "Headless one-shot agent with schema-validated JSON / stream-json output",
  async run(argv, ctx): Promise<number> {
    if (hasDuplicateRunMaxWallClock(argv)) {
      stderr.write("dirgha run: --max-wall-clock-ms may only be specified once\n");
      return RUN_EXIT_USAGE;
    }
    const { flags, positionals, unknownFlags, multi } = parseFlags(argv);
    if (flags.help === true || flags.h === true || argv[0] === "help") {
      stdout.write(`${RUN_USAGE}\n`);
      return 0;
    }
    if (unknownFlags.length > 0) {
      stderr.write(
        `dirgha run: unknown option(s) ${unknownFlags.map((f) => `--${f}`).join(", ")}\n${RUN_USAGE}\n`,
      );
      return RUN_EXIT_USAGE;
    }
    const interactive = flags.interactive === true || flags.i === true;
    let inputFormat: "text" | "stream-json" = "text";
    if (flags["input-format"] !== undefined) {
      if (flags["input-format"] === "text" || flags["input-format"] === "stream-json") {
        inputFormat = flags["input-format"];
      } else {
        stderr.write(
          `dirgha run: invalid --input-format (expected: text | stream-json)\n${RUN_USAGE}\n`,
        );
        return RUN_EXIT_USAGE;
      }
    }
    const format = parseFormat(flags);
    if (!format) {
      stderr.write(
        `dirgha run: invalid --output-format (expected: text | json | stream-json)\n${RUN_USAGE}\n`,
      );
      return RUN_EXIT_USAGE;
    }
    if (interactive) {
      if (format !== "text") {
        stderr.write(
          "dirgha run: --interactive requires --output-format text\n",
        );
        return RUN_EXIT_USAGE;
      }
      if (inputFormat === "stream-json") {
        stderr.write(
          "dirgha run: --interactive cannot be combined with --input-format stream-json\n",
        );
        return RUN_EXIT_USAGE;
      }
    }
    const cwdFlag = typeof flags.cwd === "string" ? flags.cwd : undefined;
    const cwd = cwdFlag ? resolve(cwdFlag) : ctx.cwd;
    if (cwdFlag && !existsSync(cwd)) {
      stderr.write(`--cwd: directory does not exist: ${cwd}\n`);
      return RUN_EXIT_USAGE;
    }
    const commandFlag = flags.command;
    if (commandFlag === true) {
      stderr.write("dirgha run: --command requires a name\n");
      return RUN_EXIT_USAGE;
    }
    let prompt: string;
    if (typeof commandFlag === "string") {
      const { commands } = await loadCustomCommands({ cwd });
      const command = commands.find(
        (candidate) => candidate.name.toLowerCase() === commandFlag.toLowerCase(),
      );
      if (!command) {
        const names = commands.map((candidate) => candidate.name).sort();
        stderr.write(
          `dirgha run: unknown command "${commandFlag}"${
            names.length > 0 ? ` (available: ${names.join(", ")})` : " (no commands in .dirgha/commands)"
          }\n`,
        );
        return RUN_EXIT_USAGE;
      }
      prompt = renderCommandPrompt(command, positionals);
    } else {
      prompt = positionals.join(" ").trim();
    }
    if (inputFormat === "text" && !prompt.trim() && !interactive) {
      stderr.write(`${RUN_USAGE}\n`);
      return RUN_EXIT_USAGE;
    }
    if (flags.file === true) {
      stderr.write(`dirgha run: --file requires a path\n${RUN_USAGE}\n`);
      return RUN_EXIT_USAGE;
    }
    const attachmentResult = loadFileAttachments(multi.file ?? [], cwd);
    if ("error" in attachmentResult) {
      stderr.write(`dirgha run: ${attachmentResult.error}\n`);
      return RUN_EXIT_USAGE;
    }
    const attachmentBlock = attachmentResult.block;
    if (flags.attach !== undefined || flags.port !== undefined) {
      if (flags.attach === true) {
        stderr.write(`dirgha run: --attach requires a URL or host:port\n${RUN_USAGE}\n`);
        return RUN_EXIT_USAGE;
      }
      if (inputFormat === "stream-json") {
        stderr.write(`dirgha run: --attach cannot be combined with --input-format stream-json\n${RUN_USAGE}\n`);
        return RUN_EXIT_USAGE;
      }
      const resolvedTarget = resolveAttachTarget(flags);
      if (!resolvedTarget.target) {
        stderr.write(`dirgha run: ${resolvedTarget.error ?? "invalid attach target"}\n${RUN_USAGE}\n`);
        return RUN_EXIT_USAGE;
      }
      const stop = new AbortController();
      const onInterrupt = (): void => stop.abort();
      process.once("SIGINT", onInterrupt);
      process.once("SIGTERM", onInterrupt);
      try {
        const explicitModel =
          typeof flags.model === "string"
            ? flags.model
            : typeof flags.m === "string"
              ? flags.m
              : undefined;
        const system =
          typeof flags.system === "string"
            ? flags.system
            : typeof flags.s === "string"
              ? flags.s
              : undefined;
        const result = await runAttached({
          target: resolvedTarget.target,
          prompt: withAttachments(prompt, attachmentBlock),
          ...(explicitModel !== undefined ? { model: explicitModel } : {}),
          ...(system !== undefined ? { system } : {}),
          format,
          signal: stop.signal,
        });
        if (result.code !== 0) return reportAttachFailure(result, format !== "text");
        return 0;
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return reportAttachFailure({ code: 3, text: "", error: message }, format !== "text");
      } finally {
        process.off("SIGINT", onInterrupt);
        process.off("SIGTERM", onInterrupt);
      }
    }
    let maxTurns: number | undefined;
    if (flags["max-turns"] !== undefined) {
      const parsed =
        typeof flags["max-turns"] === "string"
          ? Number(flags["max-turns"])
          : Number.NaN;
      if (!Number.isSafeInteger(parsed) || parsed < 1) {
        stderr.write("dirgha run: --max-turns must be a positive integer\n");
        return RUN_EXIT_USAGE;
      }
      maxTurns = parsed;
    }
    let mode: Mode = "act";
    if (flags.mode !== undefined) {
      if (
        typeof flags.mode !== "string" ||
        !(MODES as readonly string[]).includes(flags.mode)
      ) {
        stderr.write(
          `dirgha run: invalid --mode (expected: ${MODES.join(" | ")})\n`,
        );
        return RUN_EXIT_USAGE;
      }
      mode = flags.mode as Mode;
    }
    const loopGuardFlagResult = parseLoopGuardFlags(flags);
    const timeoutFlagResult = parseProviderTimeoutFlag(flags);
    const optionErrors = [
      ...loopGuardFlagResult.errors,
      ...(timeoutFlagResult.error ? [timeoutFlagResult.error] : []),
    ];
    if (optionErrors.length > 0) {
      stderr.write(
        `dirgha run: ${optionErrors.join("; ")}\n${RUN_USAGE}\n`,
      );
      return RUN_EXIT_USAGE;
    }
    let maxWallClockMs: number | undefined;
    try {
      maxWallClockMs = parseRunMaxWallClockMs(flags["max-wall-clock-ms"]);
    } catch (error) {
      stderr.write(`dirgha run: ${error instanceof Error ? error.message : String(error)}\n`);
      return RUN_EXIT_USAGE;
    }
    let jsonSchema: Record<string, unknown> | undefined;
    if (flags["json-schema"] !== undefined) {
      const raw = flags["json-schema"];
      if (typeof raw !== "string" || raw.trim() === "") {
        stderr.write(`dirgha run: --json-schema needs a JSON schema or a path to a schema file\n${RUN_USAGE}\n`);
        return RUN_EXIT_USAGE;
      }
      const loaded = loadJsonSchemaArgument(raw, cwd);
      if (!loaded.schema) {
        stderr.write(`dirgha run: --json-schema: ${loaded.error}\n`);
        return RUN_EXIT_USAGE;
      }
      jsonSchema = loaded.schema;
    }
    const mcpEnabled = flags["no-mcp"] !== true;
    if (flags.session === true) {
      stderr.write("dirgha run: --session requires a session id\n");
      return RUN_EXIT_USAGE;
    }
    const continuity: ContinuityFlags = {
      continue: flags.continue === true,
      session: typeof flags.session === "string" ? flags.session : undefined,
      fork: flags.fork === true,
    };
    let continuedSessionId: string | undefined;
    let history: Message[] | undefined;
    if (continuityRequested(continuity)) {
      const flagError = continuityFlagError(continuity);
      if (flagError) {
        stderr.write(`dirgha run: ${flagError}\n${RUN_USAGE}\n`);
        return RUN_EXIT_USAGE;
      }
      const resolved = await resolveContinuity(continuity);
      if (!resolved.ok) {
        stderr.write(`dirgha run: ${resolved.error}\n`);
        return RUN_EXIT_USAGE;
      }
      continuedSessionId = resolved.sessionId;
      history = resolved.history;
    }
    if (flags.title === true) {
      stderr.write("dirgha run: --title requires a text value\n");
      return RUN_EXIT_USAGE;
    }
    const title = typeof flags.title === "string" && flags.title.trim().length > 0
      ? flags.title.trim()
      : undefined;
    const REASONING_LEVELS = ["off", "low", "medium", "high"] as const;
    let thinking: "off" | "low" | "medium" | "high" | undefined;
    if (flags.reasoning !== undefined) {
      if (
        typeof flags.reasoning !== "string" ||
        !(REASONING_LEVELS as readonly string[]).includes(flags.reasoning)
      ) {
        stderr.write(
          `dirgha run: invalid --reasoning (expected: ${REASONING_LEVELS.join(" | ")})\n`,
        );
        return RUN_EXIT_USAGE;
      }
      thinking = flags.reasoning as "off" | "low" | "medium" | "high";
    }

    let agentProfile: AgentProfile | undefined;
    if (flags.agent !== undefined) {
      const name = typeof flags.agent === "string" ? flags.agent.trim() : "";
      if (!name) {
        stderr.write("dirgha run: --agent requires a name\n");
        return RUN_EXIT_USAGE;
      }
      const { loadAgentDefinitions, resolveAgentProfile } = await import("../../agents/definitions.js");
      const { builtInTools } = await import("../../tools/index.js");
      const { agents } = await loadAgentDefinitions({
        cwd,
        knownTools: builtInTools.map((tool) => tool.name),
      });
      agentProfile = resolveAgentProfile(name, agents);
      if (!agentProfile) {
        stderr.write(`dirgha run: unknown agent "${name}"\n`);
        return RUN_EXIT_USAGE;
      }
    }

    let config;
    try {
      config = await loadConfig(cwd);
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      return writeRunFailure({
        format,
        model:
          typeof flags.model === "string"
            ? flags.model
            : typeof flags.m === "string"
              ? flags.m
              : "unknown",
        code: "CONFIG_LOAD_FAILED",
        message,
      });
    }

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
        return writeRunFailure({
          format,
          model: explicitModel,
          code: "MODEL_AMBIGUOUS",
          message: resolved.error,
        });
      }
      model = resolved.model;
    } else if (agentProfile?.model !== undefined) {
      model = resolveModelAlias(agentProfile.model);
    } else {
      model = resolveModelAlias(config.model);
    }
    const system =
      typeof flags.system === "string"
        ? flags.system
        : typeof flags.s === "string"
          ? flags.s
          : undefined;

    const stop = new AbortController();
    const onInterrupt = (): void => stop.abort();
    // Signal events, not stdin TTY state, own cancellation. This also works
    // when run is a child process or input is piped in a CI/supervisor.
    process.once("SIGINT", onInterrupt);
    process.once("SIGTERM", onInterrupt);
    const runOne = (
      promptText: string,
      sessionOverride?: string,
      historyOverride?: Message[],
    ): Promise<number> => {
      const sessionId = sessionOverride ?? continuedSessionId;
      const turnHistory = historyOverride ?? history;
      return runHeadless({
        prompt: withAttachments(promptText, attachmentBlock),
        cwd,
        config,
        model,
        mode,
        ...(ctx.providerFactory ? { providerFactory: ctx.providerFactory } : {}),
        signal: stop.signal,
        ...(system !== undefined ? { system } : {}),
        ...(maxTurns !== undefined ? { maxTurns } : {}),
        outputFormat: format,
        ...(Object.keys(loopGuardFlagResult.loopGuard).length > 0
          ? { loopGuard: loopGuardFlagResult.loopGuard }
          : {}),
        ...(timeoutFlagResult.timeoutMs !== undefined
          ? { providerTimeoutMs: timeoutFlagResult.timeoutMs }
          : {}),
        ...(maxWallClockMs !== undefined ? { maxWallClockMs } : {}),
        ...(jsonSchema !== undefined ? { jsonSchema } : {}),
        ...(mcpEnabled ? {} : { mcp: false }),
        ...(sessionId !== undefined ? { sessionId } : {}),
        ...(turnHistory !== undefined ? { history: turnHistory } : {}),
        ...(title !== undefined ? { title } : {}),
        ...(thinking !== undefined ? { thinking } : {}),
        ...(flags.thinking === true ? { showThinking: true } : {}),
        ...(agentProfile !== undefined ? { agent: agentProfile } : {}),
      });
    };
    try {
      if (interactive) {
        const interactiveSessionId = continuedSessionId ?? randomUUID();
        let turns = 0;
        const runPrompt = async (promptText: string): Promise<number> => {
          let turnHistory: Message[] | undefined = history;
          if (turns > 0) {
            const resolved = await resolveContinuity({
              session: interactiveSessionId,
            });
            if (resolved.ok) turnHistory = resolved.history;
          }
          turns += 1;
          return runOne(promptText, interactiveSessionId, turnHistory);
        };
        const footer = createReadlineFooter({
          input: ctx.stdin ?? process.stdin,
          output: process.stdout,
        });
        return await runInteractiveLoop({
          initialPrompt: prompt,
          runPrompt,
          footer,
        });
      }
      if (inputFormat === "stream-json") {
        const raw = await readStreamText(ctx.stdin ?? process.stdin);
        const parsed = parseStreamJsonInput(raw);
        if (parsed.errors.length > 0) {
          stderr.write(
            `dirgha run: --input-format stream-json: ${parsed.errors.join("; ")}\n${RUN_USAGE}\n`,
          );
          return RUN_EXIT_USAGE;
        }
        if (parsed.prompts.length === 0) {
          stderr.write(
            `dirgha run: --input-format stream-json: no prompt records on stdin\n${RUN_USAGE}\n`,
          );
          return RUN_EXIT_USAGE;
        }
        let code = 0;
        for (const promptText of parsed.prompts) {
          code = await runOne(promptText);
          if (code !== 0) break;
        }
        return code;
      }
      return await runOne(prompt);
    } finally {
      process.removeListener("SIGINT", onInterrupt);
      process.removeListener("SIGTERM", onInterrupt);
    }
  },
};
