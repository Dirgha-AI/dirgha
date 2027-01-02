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
 * Exit codes: 0 ok · 2 usage, provider setup failure, or a run that ended
 * with stopReason "error". Unknown flags are rejected rather than ignored;
 * `--output-format` belongs to `dirgha run`.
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
  HEADLESS_SHELL_SANDBOX,
  headlessAllowedTools,
} from "../../safety/headless-policy.js";
import { createDefaultGuardDecisionLog } from "../../safety/guard/default-log.js";
import { enforceMode } from "../../context/mode-enforcement.js";
import type { AgentResult, Message } from "../../kernel/types.js";
import { MODES, modePreamble, type Mode } from "../../context/mode.js";
import type { Subcommand } from "./index.js";
import { loadSoul } from "../../context/soul.js";
import { loadProjectPrimer, composeSystemPrompt, formatMcpInstructionsSection } from "../../context/primer.js";
import {
  loadAutoMemoryContext,
  makeTurnMemoryNote,
  recordAutoMemory,
} from "../../context/auto-memory.js";
import { ledgerScope, renderLedgerContext } from "../../context/ledger.js";
import { queryKb } from "../../context/kb-query.js";
import { probeGitState, renderGitState } from "../../context/git-state.js";
import { createSessionStore, type Session } from "../../context/session.js";
import { appendStepCost } from "../../intelligence/cost-ledger.js";
import { registerSession } from "../../state/index.js";
import { loadHeadlessMcpTools } from "../headless-mcp.js";
import {
  mergeLoopGuardConfig,
  parseLoopGuardFlags,
  parseProviderTimeoutFlag,
} from "../headless-options.js";

const DEFAULT_ASK_MAX_TURNS = 30;
const ASK_EXIT_USAGE = 2;

/** Flags `ask` itself reads. */
const ASK_FLAGS = new Set([
  "help",
  "h",
  "json",
  "no-mcp",
  "lsp",
  "no-lsp",
  "model",
  "m",
  "system",
  "s",
  "mode",
  "max-turns",
  "cwd",
  "max-identical-refusals",
  "max-identical-errors",
  "max-repeated-tool-calls",
  "max-identical-content-repeats",
  "max-turns-without-progress",
  "max-no-progress-turns",
  "provider-timeout-ms",
]);

/** Global switches main.ts applies before dispatching a subcommand. */
const GLOBAL_FLAGS = new Set([
  "offline",
  "clean",
  "plain",
  "theme",
  "sandbox",
  "sandbox-allow-network",
  "sandbox-deny-network",
  "otel",
  "animations",
  "no-animations",
  "debug-timing",
]);

const ASK_USAGE = [
  'usage: dirgha ask "<prompt>" [options]',
  "  -m, --model <id>                         Model id (default from config)",
  "  -s, --system <text>                      Extra system prompt",
  "  --mode <plan|act|yolo|verify|ask>        Execution mode (default: act)",
  "  --max-turns <n>                          Max agent turns (default: 30)",
  "  --cwd <dir>                              Workspace directory for tools",
  "  --max-identical-refusals <n>             Loop guard: identical failing calls before abort (default 6)",
  "  --max-identical-errors <n>               Loop guard: identical error text before abort (default 6)",
  "  --max-repeated-tool-calls <n>            Loop guard: identical tool calls before abort (default 8)",
  "  --max-identical-content-repeats <n>      Loop guard: identical error content before abort (default 6)",
  "  --max-turns-without-progress <n>         Loop guard: unchanged assistant output turns (default 3)",
  "  --max-no-progress-turns <n>              Loop guard: turns with no successful tool call (default 6)",
  "  --provider-timeout-ms <ms>               Provider request timeout in milliseconds",
  "  --no-mcp                                 Do not load configured MCP servers",
  "  --lsp / --no-lsp                         Enable/disable opt-in language servers",
  "  --json                                   NDJSON event stream (kernel events)",
  "  --help                                   Show this help",
].join("\n");

async function buildAskSystem(opts: {
  cwd: string;
  mode: Mode;
  userSystem?: string;
  firstTurn?: string;
  lspContext?: string;
  autoMemory?: boolean;
}): Promise<string> {
  const [soulLoaded, primerLoaded, ledgerCtx, autoMemoryCtx] = await Promise.all([
    Promise.resolve(loadSoul()),
    Promise.resolve(loadProjectPrimer(opts.cwd)),
    renderLedgerContext(ledgerScope("default")).catch(() => ""),
    loadAutoMemoryContext({
      enabled: opts.autoMemory === true,
      cwd: opts.cwd,
    }).catch(() => ""),
  ]);

  let kbCtx: string | undefined;
  if (opts.firstTurn) {
    kbCtx = await queryKb(opts.firstTurn, 5).catch(() => undefined);
  }

  return composeSystemPrompt({
    soul: soulLoaded.text,
    modePreamble: modePreamble(opts.mode),
    primer: primerLoaded.primer,
    autoMemoryContext: autoMemoryCtx,
    ledgerContext: ledgerCtx,
    kbContext: kbCtx,
    lspContext: opts.lspContext,
    gitState: renderGitState(probeGitState(opts.cwd)),
    userSystem: opts.userSystem,
  });
}

export const askSubcommand: Subcommand = {
  name: "ask",
  description: "Headless one-shot agent (with tools, --max-turns 30 default)",
  async run(argv, ctx): Promise<number> {
    const { flags, positionals, unknownFlags } = parseFlags(argv);
    if (flags.help === true || flags.h === true || argv[0] === "help") {
      stdout.write(`${ASK_USAGE}\n`);
      return 0;
    }
    if (unknownFlags.length > 0) {
      const shown = unknownFlags
        .map((flag) => (flag.length === 1 ? `-${flag}` : `--${flag}`))
        .join(", ");
      stderr.write(
        `dirgha ask: unsupported option(s) ${shown}\n${ASK_USAGE}\n`,
      );
      return ASK_EXIT_USAGE;
    }
    const unsupported = Object.keys(flags).filter(
      (flag) => !ASK_FLAGS.has(flag) && !GLOBAL_FLAGS.has(flag),
    );
    if (unsupported.length > 0) {
      const shown = unsupported
        .map((flag) => (flag.length === 1 ? `-${flag}` : `--${flag}`))
        .join(", ");
      const hint =
        unsupported.includes("output-format") || unsupported.includes("format")
          ? '\nFor schema-validated JSON output use: dirgha run "<prompt>" --output-format json'
          : unsupported.includes("yolo")
            ? '\nFor yolo mode use: dirgha ask --mode yolo "<prompt>"'
            : "";
      stderr.write(
        `dirgha ask: unsupported option(s) ${shown}${hint}\n${ASK_USAGE}\n`,
      );
      return ASK_EXIT_USAGE;
    }
    const prompt = positionals.join(" ").trim();
    if (!prompt) {
      stderr.write(`${ASK_USAGE}\n`);
      return ASK_EXIT_USAGE;
    }
    for (const [key, label] of [
      ["model", "--model"],
      ["m", "-m"],
      ["system", "--system"],
      ["s", "-s"],
      ["cwd", "--cwd"],
    ] as const) {
      if (flags[key] === true) {
        stderr.write(`dirgha ask: ${label} requires a value\n${ASK_USAGE}\n`);
        return ASK_EXIT_USAGE;
      }
    }
    const loopGuardFlagResult = parseLoopGuardFlags(flags);
    const timeoutFlagResult = parseProviderTimeoutFlag(flags);
    const optionErrors = [
      ...loopGuardFlagResult.errors,
      ...(timeoutFlagResult.error ? [timeoutFlagResult.error] : []),
    ];
    if (optionErrors.length > 0) {
      stderr.write(`${optionErrors.join("\n")}\n${ASK_USAGE}\n`);
      return ASK_EXIT_USAGE;
    }
    let maxTurns = DEFAULT_ASK_MAX_TURNS;
    if (flags["max-turns"] !== undefined) {
      const raw = flags["max-turns"];
      const parsed =
        typeof raw === "string" && /^\d+$/.test(raw.trim())
          ? Number.parseInt(raw, 10)
          : Number.NaN;
      if (!Number.isFinite(parsed) || parsed < 1) {
        stderr.write("dirgha ask: --max-turns must be a positive integer\n");
        return ASK_EXIT_USAGE;
      }
      maxTurns = parsed;
    }
    let resolvedMode: Mode = "act";
    if (flags.mode !== undefined) {
      if (
        typeof flags.mode !== "string" ||
        !(MODES as readonly string[]).includes(flags.mode)
      ) {
        stderr.write(
          `dirgha ask: invalid --mode (expected: ${MODES.join(" | ")})\n`,
        );
        return ASK_EXIT_USAGE;
      }
      resolvedMode = flags.mode as Mode;
    }
    // Honour --cwd so callers can scope tool calls to a specific directory
    // without spawning the whole process under that dir. Falls back to the
    // SubcommandCtx-supplied cwd (which is process.cwd()).
    const cwdFlag = typeof flags.cwd === "string" ? flags.cwd : undefined;
    const cwd = cwdFlag ? resolve(cwdFlag) : ctx.cwd;
    if (cwdFlag && !existsSync(cwd)) {
      stderr.write(`--cwd: directory does not exist: ${cwd}\n`);
      return ASK_EXIT_USAGE;
    }
    const config = await loadConfig(cwd);
    if (flags.lsp === true) {
      config.lsp = { ...(config.lsp ?? {}), enabled: true };
    }
    if (flags["no-lsp"] === true) {
      config.lsp = { ...(config.lsp ?? {}), enabled: false };
    }
    const loopGuard = mergeLoopGuardConfig(
      config.loopGuard,
      loopGuardFlagResult.loopGuard,
    );
    const providerTimeoutMs =
      timeoutFlagResult.timeoutMs ?? config.providerTimeoutMs;
    const mcpEnabled = flags["no-mcp"] !== true;
    const { configureLsp, renderLspContext, getLspManager } = await import(
      "../../lsp/index.js"
    );
    configureLsp(config.lsp, {
      cwd,
      onNotice: (msg) => stderr.write(`${msg}\n`),
    });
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
    const userSystem =
      typeof flags.system === "string"
        ? flags.system
        : typeof flags.s === "string"
          ? flags.s
          : undefined;
    const json = flags.json === true;
    const modeHooks = enforceMode(resolvedMode);
    const lspContext = await renderLspContext(cwd, {
      ...(config.lsp?.maxFiles !== undefined
        ? { maxFiles: config.lsp.maxFiles }
        : {}),
    }).catch(() => "");
    const system = await buildAskSystem({
      cwd,
      mode: resolvedMode,
      userSystem,
      firstTurn: prompt,
      lspContext,
      autoMemory: config.autoMemory === true,
    });

    const providers = new ProviderRegistry(
      providerTimeoutMs !== undefined ? { timeoutMs: providerTimeoutMs } : {},
    );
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

    // Headless subcommands bypass main.ts's interactive permission engine.
    // Install the fail-closed Lokahi-backed engine explicitly so secrets,
    // path escapes and destructive shell remain refused in `dirgha ask`.
    const guardLog = createDefaultGuardDecisionLog();

    // Load configured MCP servers (same config sources as the interactive
    // CLI: ~/.dirgha/mcp.json, project .mcp.json/.cursor/mcp.json,
    // config.mcpServers, opt-in Savvy). Bridged tools are added to the
    // registry and to the headless allowlist; every call still goes through
    // the headless permission engine and the Guard decision log.
    let mcpShutdown: () => Promise<void> = async () => {};
    const mcpToolNames: string[] = [];
    let mcpInstructions: Record<string, string> = {};
    if (mcpEnabled) {
      try {
        const mcp = await loadHeadlessMcpTools({
          cwd,
          config,
          onWarn: (msg) => stderr.write(`warning: ${msg}\n`),
        });
        mcpShutdown = mcp.shutdown;
        mcpInstructions = mcp.instructions ?? {};
        for (const tool of mcp.tools) {
          try {
            registry.register(tool);
            mcpToolNames.push(tool.name);
          } catch (err) {
            stderr.write(
              `warning: mcp tool '${tool.name}' not registered: ${err instanceof Error ? err.message : String(err)}\n`,
            );
          }
        }
      } catch (err) {
        stderr.write(
          `warning: MCP load failed: ${err instanceof Error ? err.message : String(err)}\n`,
        );
      }
    }

    const permission = createHeadlessPermissionEngine(cwd, {
      onAdvisory: (msg) => stderr.write(`${msg}\n`),
      guardLog,
      extraAllowedTools: mcpToolNames,
    });
    const executor = createToolExecutor({
      registry,
      cwd,
      sessionId,
      permission,
      guardLog,
      executionMode: resolvedMode,
    });
    const sanitized = registry.sanitize({
      descriptionLimit: 200,
      allowlist: headlessAllowedTools(mcpToolNames),
    });
    const systemParts = [system, formatMcpInstructionsSection(mcpInstructions)].filter(
      (part): part is string => typeof part === "string" && part.trim().length > 0,
    );
    const systemText = systemParts.join("\n\n");

    let resolvedProvider: ReturnType<typeof providers.forModel>;
    try {
      resolvedProvider = providers.forModel(model);
    } catch (err) {
      const { authenticatedProviderEnvs, enrichProviderKeyError } =
        await import("../provider-defaults.js");
      const raw = err instanceof Error ? err.message : String(err);
      const message = enrichProviderKeyError(raw);
      if (json) {
        events.emit({ type: "error", message, reason: "provider" });
      } else {
        const needsOnboarding =
          err instanceof Error &&
          err.name === "ProviderError" &&
          raw.includes("_API_KEY is required") &&
          authenticatedProviderEnvs().length === 0;
        const hint = needsOnboarding
          ? `\n${(await import("../first-run.js")).firstRunHint()}`
          : "";
        stderr.write(`[ask] ${message}${hint}\n`);
      }
      return ASK_EXIT_USAGE;
    }

    taskDelegatorRef.current = new SubagentDelegator({
      registry,
      providers,
      defaultModel: model,
      cwd,
      parentSessionId: sessionId,
      sandboxPolicy: HEADLESS_SHELL_SANDBOX,
    });

    // Every headless run persists its session to the shared JSONL store
    // (~/.dirgha/sessions/<id>.jsonl) before the loop starts, so a killed or
    // interrupted run is resumable and `dirgha history` sees it. When the store
    // cannot be written (read-only HOME or sandboxed CI), warn and continue
    // without persistence instead of failing or leaking open handles.
    const messages: Message[] = [];
    if (systemText.length > 0) {
      messages.push({ role: "system", content: systemText });
    }
    messages.push({ role: "user", content: prompt });

    let session: Session | undefined;
    try {
      session = await createSessionStore().create(sessionId);
      void registerSession(sessionId, model).catch(() => {});
      if (systemText.length > 0) {
        await session.append({
          type: "message",
          ts: new Date().toISOString(),
          message: { role: "system", content: systemText },
        });
      }
      // The user prompt reaches disk before any model call so a crash mid-stream
      // still leaves a recoverable transcript prefix.
      await session.append({
        type: "message",
        ts: new Date().toISOString(),
        message: { role: "user", content: prompt },
      });
    } catch (err) {
      session = undefined;
      stderr.write(
        `[ask] warning: session persistence unavailable (${err instanceof Error ? err.message : String(err)}); continuing without saving\n`,
      );
    }

    events.subscribe(async (ev) => {
      try {
        if (ev.type === "step_cost") {
          if (session) {
            await session.append({
              type: "usage",
              ts: new Date().toISOString(),
              usage: {
                inputTokens: ev.inputTokens,
                outputTokens: ev.outputTokens,
                cachedTokens: ev.cachedTokens,
                costUsd: ev.costUsd ?? 0,
              },
            });
          }
          await appendStepCost({
            sessionId,
            threadId: sessionId,
            step: ev.turnIndex,
            role: ev.role,
            provider: ev.provider,
            model: ev.model,
            inputTokens: ev.inputTokens,
            outputTokens: ev.outputTokens,
            cachedTokens: ev.cachedTokens,
            costUsd: ev.costUsd,
            pricing: ev.pricing,
          });
        }
      } catch {
        /* never let persistence I/O break the run */
      }
    });

    let result: AgentResult;
    try {
      result = await runAgentLoop({
        sessionId,
        model,
        messages,
        tools: sanitized.definitions,
        maxTurns,
        provider: resolvedProvider,
        toolExecutor: executor,
        events,
        ...(session ? { session } : {}),
        ...(modeHooks !== undefined ? { hooks: modeHooks } : {}),
        ...(Object.keys(loopGuard).length > 0 ? { loopGuard } : {}),
      });
    } finally {
      await Promise.race([
        Promise.allSettled([
          getLspManager().shutdown(),
          mcpShutdown().catch(() => {}),
        ]),
        new Promise((r) => setTimeout(r, 1500)),
      ]).catch(() => {});
    }
    if (result.stopReason !== "error") {
      try {
        await recordAutoMemory(
          { enabled: config.autoMemory === true, cwd },
          makeTurnMemoryNote(prompt, result.stopReason),
        );
      } catch {
        /* auto-memory write failures must not break the command */
      }
    }
    if (!json) stdout.write("\n");
    return result.stopReason === "error" ? 2 : 0;
  },
};
