#!/usr/bin/env node
/**
 * CLI entry point.
 *
 * Default behaviour: when a prompt is provided on the command line, run
 * a single turn non-interactively and exit. When no prompt is provided
 * and stdin is a TTY, enter the interactive REPL. When stdin is piped,
 * read the prompt from stdin and run non-interactively.
 */

import { argv, cwd, exit, stdin, stdout } from "node:process";
import { randomUUID } from "node:crypto";
import { statSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import type { Message } from "../kernel/types.js";
import type {
  ContextTransformOptions,
  ContextTransformResult,
} from "../kernel/context-transform.js";
import { parseFlags } from "./flags.js";
import { CLI_HELP } from "./help-text.js";
import {
  redactCliSecrets,
  reportFatalError,
  wantsJsonOutput,
} from "./error-boundary.js";
import type { Mode } from "../context/mode.js";
import { createRequire } from "node:module";
// Manifest-only subcommand barrel (T-395): importing it loads no subcommand
// module — `suggestCommand` answers from names/aliases, `loadSubcommand`
// dynamically imports exactly one verb's module. Safe as a static import
// precisely because the barrel holds no static subcommand imports.
import {
  findSubcommandManifest,
  isKnownVerb,
  loadSubcommand,
  suggestCommand,
} from "./subcommands/index.js";
import { extractLinearCodeCliTail, isLinearCodeListTail, LINEAR_CODE_PARSE_OPTIONS } from "./linear-code-options.js";

// Everything heavy (agent loop, tools, providers, TUI, subcommand barrel,
// extensions) is lazy-loaded inside main() — see the staged imports there.
// Static imports on the help/version path are limited to Node builtins,
// the flag parser, and the dependency-free help text, so `dirgha --help`
// and `dirgha --version` exit without loading the full module graph.

// `--version` / `-V` prints the package version and exits, matching every
// other CLI on the planet. Without this, the flag-parser strips `--version`
// as a generic boolean and falls through to the interactive REPL.
const PKG_VERSION: string = (() => {
  try {
    const req = createRequire(import.meta.url);
    const pkg = req("../../package.json") as { version?: string };
    return typeof pkg.version === "string" ? pkg.version : "0.0.0-dev";
  } catch {
    return "0.0.0-dev";
  }
})();

// Global `--log-level` threshold (X-15). The same table lives in
// src/cli/log-level.ts; it is inlined here so `main.ts` keeps its static
// imports to builtins plus the four modules the startup-laziness guard
// allows (flags, help text, error boundary, manifest barrel).
const LOG_LEVEL_NAMES = ["DEBUG", "INFO", "WARN", "ERROR"] as const;
type CliLogLevel = (typeof LOG_LEVEL_NAMES)[number];

function parseCliLogLevel(value: unknown): CliLogLevel | null {
  if (typeof value !== "string") return null;
  const upper = value.trim().toUpperCase();
  return (LOG_LEVEL_NAMES as readonly string[]).includes(upper)
    ? (upper as CliLogLevel)
    : null;
}

async function main(): Promise<void> {
  // First-run wizard: when the user runs `dirgha` with no arguments and
  // no provider API keys are configured at all, show the welcome wizard.
  // A saved key or a chosen local Ollama model returns `"launch"`, which
  // falls through into normal startup. Demo/skip exits cleanly, while the
  // desktop choice dispatches to its subcommand. Subcommands like `setup`,
  // `keys set`, `login` still work so users can configure things without
  // the wizard blocking them.
  const rawArgs = argv.slice(2);
  // `dirgha --modules` is a convenience alias for the `modules` subcommand.
  if (rawArgs[0] === "--modules") rawArgs[0] = "modules";
  // Universal CLI verbs: `dirgha help [<verb>]` and `dirgha version` are
  // aliases for `--help` / `--version`. Handled before the first-run wizard
  // and before any config, key or provider load, so a stuck user always gets
  // help and no verb can be mistaken for a prompt.
  if (rawArgs[0] === "help") {
    const topic = rawArgs[1];
    if (!topic || topic.startsWith("-")) {
      stdout.write(CLI_HELP);
      exit(0);
    }
    rawArgs.splice(0, rawArgs.length, topic, "--help");
    argv.splice(2, argv.length - 2, topic, "--help");
  }
  if (rawArgs[0] === "version") {
    stdout.write(`dirgha ${PKG_VERSION}\n`);
    exit(0);
  }
  const isBareInvocation = rawArgs.length === 0;
  // If offline mode is already requested through the environment, install
  // the fetch guard before any startup probe or first-run detection.
  if (process.env["DIRGHA_OFFLINE"]) {
    const { isOfflineMode, installOfflineFetchGuard } =
      await import("../providers/offline.js");
    if (isOfflineMode()) installOfflineFetchGuard();
  }
  if (isBareInvocation) {
    const { runOnboarding } = await import("./onboarding.js");
    const result = await runOnboarding();
    if (result.outcome === "exit" || result.outcome === "skip") exit(0);
  }

  const linearCodeTail = extractLinearCodeCliTail(rawArgs);
  const parseOptions = linearCodeTail === undefined ? undefined : LINEAR_CODE_PARSE_OPTIONS;
  let { flags, positionals, unknownFlags, unknownEqualsFlags, multi, missingValueFlags } = parseFlags(
    argv.slice(2),
    parseOptions,
  );
  if (linearCodeTail !== undefined && positionals[0] !== "linear-code") {
    // A global boolean that shares a letter with a Linear-only short option
    // (e.g. `-i`) leaves the option's value as a positional; the tail
    // extractor already found the verb, so keep dispatch on it.
    positionals = ["linear-code", ...positionals.filter((token) => token !== "linear-code")];
  }

  // A global help flag before the verb (`dirgha -h mcp`, `dirgha --help mcp
  // start`) is a help request for that verb, not a request to run it with
  // the flag dropped: normalize it to the scoped form `<verb> --help` so the
  // verb prints usage and no session, config or listener is touched.
  if ((flags.help === true || flags.h === true) && positionals.length > 0) {
    const verb = positionals[0]!;
    rawArgs.splice(0, rawArgs.length, verb, "--help");
    argv.splice(2, argv.length - 2, verb, "--help");
    ({ flags, positionals, unknownFlags, unknownEqualsFlags, multi, missingValueFlags } = parseFlags(argv.slice(2), parseOptions));
  }

  let extraWorkspaceRoots: string[] = [];
  let toolWritableRoots: string[] = [cwd()];
  const addDirs = multi["add-dir"] ?? [];
  if (addDirs.length > 0) {
    const { resolveAddDirs, workspaceRoots } = await import("./workspace-roots.js");
    const addDirResult = resolveAddDirs(cwd(), addDirs);
    if (!addDirResult.ok) {
      process.stderr.write(`${addDirResult.error}\n`);
      exit(1);
    }
    extraWorkspaceRoots = addDirResult.roots;
    toolWritableRoots = workspaceRoots(cwd(), extraWorkspaceRoots);
  }

  // Top-level help only fires when there's no verb. With a verb present
  // (e.g. `dirgha fleet --help`), let the subcommand handle its own help
  // so users get scoped docs. This check runs before any heavy module is
  // loaded — `--help` is typically the first command a new user runs and
  // must exit fast (the subcommand barrel, tools, providers, and TUI all
  // load lazily below). Typo detection below is a no-op here because it
  // requires a positional verb, so help-before-typo preserves precedence.
  if ((flags.help || flags.h) && positionals.length === 0) {
    stdout.write(CLI_HELP);
    exit(0);
  }

  // A value option with no value used to degrade to boolean `true` and let the
  // command silently fall back to a default. Name the option and stop (exit 2,
  // the usage-error code) before any dispatch or side effect.
  if (missingValueFlags.length > 0 && !flags.help && !flags.h) {
    const name = missingValueFlags[0]!;
    const spelling = name.length === 1 ? `-${name}` : `--${name}`;
    process.stderr.write(
      `dirgha: option ${spelling} requires a value\n\n` +
        `  ${spelling} <value>\n\n` +
        `Run 'dirgha --help' or 'dirgha <command> --help' for usage.\n`,
    );
    exit(2);
  }

  // `--add-dir=<path>` is a global value option. parseFlags intentionally
  // preserves the legacy unknownFlags assertion for equals spellings, so
  // exclude this dispatched global from the separate string diagnostic only.
  // Unknown `--typo=value` options remain top-level usage errors.
  const topLevelUnknownFlags = [
    ...unknownFlags,
    ...unknownEqualsFlags.filter((key) => key !== "add-dir"),
  ];
  const dispatchedVerb = positionals[0];
  const hasKnownVerb =
    dispatchedVerb === "config" ||
    (dispatchedVerb !== undefined && isKnownVerb(dispatchedVerb));
  if (!hasKnownVerb && topLevelUnknownFlags.length > 0 && !flags.help && !flags.h) {
    const shown = topLevelUnknownFlags.map((flag) => (flag.length === 1 ? `-${flag}` : `--${flag}`)).join(", ");
    process.stderr.write(
      `dirgha: unknown option${topLevelUnknownFlags.length === 1 ? "" : "s"}: ${shown}\n` +
        "Run 'dirgha --help' for global options, or place command-specific options after a command.\n",
    );
    exit(2);
  }

  // Upfront typo detection — runs before any hardcoded dispatch so that
  // a misspelled verb (e.g. `logi`, `lgout`, `udpate`) never falls through
  // to interactive mode. Manifest-only since T-395: `suggestCommand` reads
  // verb names/aliases from the lightweight barrel manifest and loads NO
  // subcommand module, so typo checks on the `--version`/help paths stay
  // cheap. Kept before the version check to preserve precedence:
  // `dirgha --version logi` reports the typo, not the version.
  {
    const verb = positionals[0];
    if (verb && !verb.startsWith('--')) {
      const knownVerb =
        verb === "config" || isKnownVerb(verb);
      const suggestion = knownVerb ? undefined : suggestCommand(verb);
      if (suggestion) {
        process.stderr.write(
          `dirgha: unknown command "${verb}"\n\nDid you mean "${suggestion}"?\n\n  dirgha ${suggestion} --help\n\n` +
            `To send it as a prompt instead: dirgha ask "${verb}"\n\n`
        );
        exit(1);
      }
      const asksForHelp =
        rawArgs.includes("--help") ||
        rawArgs.includes("-h") ||
        rawArgs[1] === "help";
      if (!knownVerb && !suggestion && asksForHelp) {
        process.stderr.write(
          `dirgha: unknown command "${verb}" — no help is available for it.\n\n` +
            `Run dirgha --help for the command list. To send it as a prompt instead: dirgha ask "${verb}"\n\n`
        );
        exit(1);
      }
      if (
        !knownVerb &&
        !suggestion &&
        positionals.length === 1 &&
        !/\s/.test(verb)
      ) {
        process.stderr.write(
          `dirgha: unknown command "${verb}"\n\n` +
            `Run dirgha --help for the command list. To send it as a prompt instead: dirgha ask "${verb}"\n\n`
        );
        exit(2);
      }
    }
  }

  // `dirgha science --version` names the science engine (and its vendored
  // fallback warning), not the CLI, so the launcher answers its own flag.
  const versionOwnedByVerb =
    positionals[0] === "science" || positionals[0] === "sci";
  if ((flags.version || flags.V) && !versionOwnedByVerb) {
    stdout.write(`dirgha ${PKG_VERSION}\n`);
    exit(0);
  }

  // Safe mode and offline mode switches. Clean mode isolates HOME before any
  // config/key/extension/memory read; offline mode installs the fetch guard
  // before any provider or startup network path can run.
  if (flags.clean === true) {
    const { enableCleanMode } = await import("./clean-mode.js");
    enableCleanMode({ isolate: true });
  }
  if (flags.offline === true) {
    const { enableOfflineMode } = await import("../providers/offline.js");
    enableOfflineMode();
  }

  // Sandbox policy flags: `--sandbox=<off|auto|strict>` plus the network
  // opt-in/out switches `--sandbox-allow-network` /
  // `--sandbox-deny-network`. A bad --sandbox value is a hard error here:
  // silently degrading a containment request to "off" would run commands
  // the user explicitly asked to confine. Valid values are propagated
  // through the process env (the same route --yolo/--mode use) so that
  // subcommand paths (ask, verify, ...) whose executors resolve policy
  // from DIRGHA_SANDBOX_MODE/DIRGHA_SANDBOX_NETWORK inherit them, and so
  // the config loader's env layer picks them up for the main path.
  // `--sandbox` is not a boolean flag, so `flags.sandbox === true` means
  // the user wrote it with no value (`dirgha --sandbox "prompt"` would
  // instead consume the prompt as the value and fail validation below).
  if (flags.sandbox !== undefined) {
    const sandboxModes = ["off", "auto", "strict"] as const;
    if (
      flags.sandbox === true ||
      typeof flags.sandbox !== "string" ||
      !(sandboxModes as readonly string[]).includes(flags.sandbox)
    ) {
      process.stderr.write(
        `dirgha: invalid --sandbox value ${JSON.stringify(flags.sandbox)}. Valid: off | auto | strict\n`,
      );
      exit(1);
    }
    process.env["DIRGHA_SANDBOX_MODE"] = flags.sandbox;
  }
  if (flags["sandbox-allow-network"] === true) {
    process.env["DIRGHA_SANDBOX_NETWORK"] = "allow";
  }
  if (flags["sandbox-deny-network"] === true) {
    // Deny wins when both switches are given: narrowing is the safe
    // direction for a network policy.
    process.env["DIRGHA_SANDBOX_NETWORK"] = "deny";
  }
if (flags.otel === true) {
    // Opt-in local span export (offline file exporter by default).
    process.env["DIRGHA_OBSERVABILITY"] = "1";
  }
  if (flags["no-animations"] === true) {
    process.env["DIRGHA_ANIMATIONS"] = "0";
  } else if (flags["animations"] === true) {
    process.env["DIRGHA_ANIMATIONS"] = "1";
    delete process.env["DIRGHA_REDUCE_MOTION"];
  }
  if (flags["debug-timing"] === true) {
    process.env["DIRGHA_DEBUG_TIMING"] = "1";
  }
  // Global diagnostics switches (X-15): --log-level DEBUG|INFO|WARN|ERROR and
  // --print-logs. The level is validated here and exported through the env so
  // subcommands and child processes inherit the same threshold.
  if (flags["log-level"] !== undefined) {
    const level = parseCliLogLevel(flags["log-level"]);
    if (!level) {
      process.stderr.write(
        `dirgha: invalid --log-level value ${JSON.stringify(flags["log-level"])}. Valid: DEBUG | INFO | WARN | ERROR\n`,
      );
      exit(2);
    }
    process.env["DIRGHA_LOG_LEVEL"] = level;
  }
  if (flags["print-logs"] === true) {
    process.env["DIRGHA_PRINT_LOGS"] = "1";
  }
  if (process.env["DIRGHA_PRINT_LOGS"] === "1") {
    const threshold = parseCliLogLevel(process.env["DIRGHA_LOG_LEVEL"]) ?? "INFO";
    if (LOG_LEVEL_NAMES.indexOf("INFO") >= LOG_LEVEL_NAMES.indexOf(threshold)) {
      process.stderr.write(
        `[INFO] dirgha ${positionals[0] ?? "(interactive)"} log-level=${threshold}\n`,
      );
    }
  }

  // Accessibility flags: propagate through the environment so subcommand
  // and interactive paths inherit them before config is loaded.
  if (flags.plain === true) {
    process.env["DIRGHA_PLAIN"] = "1";
  }
  if (flags.theme === true) {
    process.stderr.write(
      "dirgha: --theme requires a value (e.g. --theme high-contrast-dark)\n",
    );
    exit(1);
  }
  if (typeof flags.theme === "string") {
    process.env["DIRGHA_THEME"] = flags.theme;
  }

  // Stage 1 (startup services): BYOK hydration, update check, extension
  // loading. Since T-395 this runs lazily via `ensureStage1()` at the point
  // of real dispatch below — NOT unconditionally after the help/version
  // exits. Help-scoped invocations (`doctor --help`, `login --help`, …)
  // skip it: printing usage needs no API keys, no update check, and no
  // extension graph. Non-help paths keep the historical order (hydration
  // before the dispatched module runs; extensions fire-and-forget).
  let stage1Done = false;
  const ensureStage1 = async (): Promise<void> => {
    if (stage1Done) return;
    stage1Done = true;
    const { hydrateEnvFromKeyStore } = await import("../auth/keystore.js");
    const { hydrateEnvFromPool } = await import("../auth/keypool.js");
    const { checkStartupUpdate, isUpdateCheckDisabled } =
      await import("./update-check.js");
    const { createExtensionAPI, loadExtensions } =
      await import("../extensions/api.js");

    const { isCleanMode } = await import("./clean-mode.js");
    const clean = isCleanMode();

    // BYOK hydration: run both in parallel — pool first (highest-priority
    // non-exhausted entry wins), then the legacy single-slot keystore for
    // backwards compat. Real env vars beat both, so a shell-exported override
    // still wins. Parallelised so a slow key-pool response doesn't block the
    // keystore read (or vice versa). Clean mode ignores stored keys entirely.
    if (!clean) {
      await Promise.all([
        hydrateEnvFromPool(),
        hydrateEnvFromKeyStore(),
      ]);
    }

    // Fire-and-forget startup update check — doesn't block launch. Gated by
    // DIRGHA_NO_UPDATE_CHECK=1 (and re-checked inside checkStartupUpdate).
    if (!clean && !isUpdateCheckDisabled()) {
      checkStartupUpdate(PKG_VERSION).catch(() => {});
    }

    // Load user extensions from ~/.dirgha/extensions/<name>/index.mjs.
    // Extensions register tools, slashes, subcommands, and event handlers.
    // Loading failures are non-fatal — the failing extension is named on
    // stderr and the rest of the CLI continues.
    //
    // Extensions are loaded fire-and-forget — they register on the extAPI
    // object and are picked up downstream regardless of load order. A slow
    // extension (e.g. one that pulls in heavy dependencies) must never block
    // the TUI from mounting. Failed extensions are reported via callback.
    const { api: extAPI, registry: extRegistry } = createExtensionAPI();
    if (!clean) {
      void (async () => {
        const { join: pathJoin } = await import("node:path");
        const { homedir: hd } = await import("node:os");
        const extResult = await loadExtensions({
          rootDir: pathJoin(hd(), ".dirgha", "extensions"),
          api: extAPI,
        });
        for (const f of extResult.failed) {
          process.stderr.write(
            `[extensions] ${f.name} failed to load: ${f.error.message}\n`,
          );
        }
      })();
    }
    // Fire-and-forget: let extension loading race with TUI mount.
    // The TUI's slash/tool registries are updated lazily when extensions
    // finish loading.
    void extRegistry; // surface for downstream wiring (slashes / tools / events)
  };

  // Help-scoped detection for hardcoded verbs: `--help`/`-h` anywhere in the
  // tail, or a leading `help` positional — the same conventions the generic
  // subcommands use to print usage and exit 0.
  const isHelpTail = (tail: string[]): boolean =>
    tail.includes("--help") || tail.includes("-h") || tail[0] === "help";

  // Subcommand dispatch (positional 0 as verb).
  if (positionals[0] === "submit-paper") {
    if (flags.help === true || flags.h === true || positionals[1] === "help") {
      stdout.write("usage: dirgha submit-paper <doi> [--open-pr]\n");
      exit(0);
    }
    const doi = positionals[1];
    if (!doi) {
      stdout.write("usage: dirgha submit-paper <doi> [--open-pr]\n");
      exit(1);
    }
    await ensureStage1();
    const { runSubmitPaper } = await import("./submit-paper.js");
    const code = await runSubmitPaper({
      doi,
      openPr: flags["open-pr"] === true,
    });
    exit(code);
  }
  // Pass the RAW argv tail (includes flags like `--provider=...`) so
  // sub-flags survive the top-level parser, the same pattern as fleet.
  if (positionals[0] === "login") {
    const verbIdx = rawArgs.indexOf("login");
    const tail =
      verbIdx >= 0 ? rawArgs.slice(verbIdx + 1) : positionals.slice(1);
    if (!isHelpTail(tail)) await ensureStage1();
    const { runLogin } = await import("./subcommands/login.js");
    exit(await runLogin(tail));
  }
  if (positionals[0] === "logout") {
    const verbIdx = rawArgs.indexOf("logout");
    const tail =
      verbIdx >= 0 ? rawArgs.slice(verbIdx + 1) : positionals.slice(1);
    if (!isHelpTail(tail)) await ensureStage1();
    const { runLogout } = await import("./subcommands/logout.js");
    exit(await runLogout(tail));
  }
  if (positionals[0] === "setup") {
    const verbIdx = rawArgs.indexOf("setup");
    const tail =
      verbIdx >= 0 ? rawArgs.slice(verbIdx + 1) : positionals.slice(1);
    if (!isHelpTail(tail)) await ensureStage1();
    const { runSetup } = await import("./subcommands/setup.js");
    exit(await runSetup(tail));
  }
  if (positionals[0] === "auth") {
    const verbIdx = rawArgs.indexOf("auth");
    const tail =
      verbIdx >= 0 ? rawArgs.slice(verbIdx + 1) : positionals.slice(1);
    if (tail.includes("--help") || tail.includes("-h") || tail[0] === "help") {
      stdout.write([
        "Usage:",
        "  dirgha auth login     Sign in via device code (opens browser)",
        "  dirgha auth logout    Remove stored credentials",
        "  dirgha auth whoami    Show current user and token details",
        "",
        "Options:",
        "  --help, -h   Show this help",
        "",
        "Set DIRGHA_GATEWAY_URL to point at a self-hosted gateway.",
      ].join("\n") + "\n");
      exit(0);
    }
    const op = (tail[0] as "login" | "logout" | "whoami") ?? "login";
    await ensureStage1();
    const { runAuth } = await import("./auth-cmd.js");
    exit(await runAuth({ op, gatewayUrl: process.env.DIRGHA_GATEWAY_URL }));
  }
  if (positionals[0] === "fleet") {
    // `dirgha fleet <launch|list|merge|discard|triple|cleanup>` —
    // parallel-agent orchestration in git worktrees. We pass the
    // RAW argv tail (positionals + flags) so the fleet dispatcher
    // can read its own subcommand-specific flags like --single,
    // --branch=<x>, --auto-merge, --strategy that the top-level
    // parser doesn't know about.
    await ensureStage1();
    const { fleetCommand } = await import("../fleet/cli-command.js");
    const { loadConfig } = await import("./config.js");
    const { resolveModelAlias } = await import("../intelligence/prices.js");
    const { resolveModelFlag } = await import("./model-flag.js");
    const config = await loadConfig(cwd());
    const verbIdx = rawArgs.indexOf("fleet");
    const tail =
      verbIdx >= 0 ? rawArgs.slice(verbIdx + 1) : positionals.slice(1);
    const explicitFleetModel =
      typeof flags.model === "string"
        ? flags.model
        : typeof flags.m === "string"
          ? flags.m
          : undefined;
    const fleetModel =
      explicitFleetModel !== undefined
        ? resolveModelFlag(explicitFleetModel)
        : { model: resolveModelAlias(config.model) };
    if (fleetModel.error) {
      process.stderr.write(`${fleetModel.error}\n`);
      exit(2);
    }
    const code = await fleetCommand(tail, {
      cwd: cwd(),
      config,
      model: fleetModel.model,
      json: flags.json === true,
      verbose: flags.verbose === true || flags.verbose === "true",
      maxTurns:
        typeof flags["max-turns"] === "string"
          ? Number.parseInt(flags["max-turns"], 10)
          : config.maxTurns,
      concurrency:
        typeof flags.concurrency === "string"
          ? Number.parseInt(flags.concurrency, 10)
          : undefined,
    });
    exit(code);
  }
  if (positionals[0] === "orchestra") {
    // `dirgha orchestra <up|list|attach|kill|down|log>` —
    // multi-agent task orchestration. Spawns N agent subprocesses,
    // manages them in an in-memory registry, and provides a TUI
    // dashboard. No tmux dependency — agents are child processes
    // managed by the dirgha CLI itself.
    await ensureStage1();
    const { orchestraCommand } = await import("../orchestra/bin.js");
    const verbIdx = rawArgs.indexOf("orchestra");
    const tail =
      verbIdx >= 0 ? rawArgs.slice(verbIdx + 1) : positionals.slice(1);
    const code = await orchestraCommand(tail, {
      json: flags.json === true,
      cwd: cwd(),
    });
    exit(code);
  }

  if (positionals[0] === "completion") {
    // Shell completion is pure string printing — no config, auth, or
    // provider is touched — so, unlike the verbs above, it never runs
    // Stage-1 hydration. Dispatched here (not via the barrel) because
    // the completion script must stay dependency-free; the verb list it
    // completes is generated from the barrel manifest + CLI_HELP.
    const verbIdx = rawArgs.indexOf("completion");
    const tail =
      verbIdx >= 0 ? rawArgs.slice(verbIdx + 1) : positionals.slice(1);
    const { completionSubcommand } = await import(
      "./subcommands/completion.js"
    );
    exit(await completionSubcommand.run(tail, { cwd: cwd() }));
  }

  if (positionals[0] === "config") {
    // Dispatched here (not via the barrel) so config edits never load the
    // agent graph or run Stage-1 hydration.
    const verbIdx = rawArgs.indexOf("config");
    const tail =
      verbIdx >= 0 ? rawArgs.slice(verbIdx + 1) : positionals.slice(1);
    const { runConfigCommand } = await import("./config.js");
    exit(await runConfigCommand(tail, { cwd: cwd() }));
  }

  // Generic subcommand dispatch. Covers: doctor, audit, stats, status,
  // init, keys, models, chat, ask, compact, export-session,
  // import-session (plus anything the auth agent adds to the barrel).
  //
  // We pass the raw argv tail (unparsed) so each subcommand can re-run
  // parseFlags with its own conventions. The tail starts after the
  // first occurrence of the verb in argv.
  {
    const verb = positionals[0];
    // Lazy dispatch (T-395): resolve the verb from the manifest first.
    // Unknown verbs (prompt text) load nothing and fall through to the
    // interactive/one-shot path below, exactly as before. Known verbs load
    // ONLY their own module via `loadSubcommand` — never the full barrel.
    // Non-help invocations run Stage-1 hydration before the module loads,
    // preserving the historical env-before-module order; help-scoped
    // invocations skip hydration/update-check/extensions entirely.
    const manifestEntry = verb ? findSubcommandManifest(verb) : undefined;
    if (verb && manifestEntry) {
      const verbIdx = rawArgs.indexOf(verb);
      let tail =
        linearCodeTail ?? (verbIdx >= 0 ? rawArgs.slice(verbIdx + 1) : positionals.slice(1));
      const helpScoped = isHelpTail(tail);
      // Profile inspection is intentionally inert: no provider hydration,
      // update check, extension loading or telemetry precedes the local read.
      const inertScoped = helpScoped || (verb === "linear-code" && isLinearCodeListTail(tail));
      if (!inertScoped) await ensureStage1();
      const cmd = await loadSubcommand(verb);
      if (cmd) {
      // Propagate top-level --mode=<value> into the subcommand's argv so
      // that `dirgha --mode=plan ask "prompt"` is equivalent to
      // `dirgha ask --mode=plan "prompt"`. Only inject when the subcommand
      // tail doesn't already contain its own --mode flag.
      const topLevelMode =
        typeof flags.mode === "string" ? flags.mode : undefined;
      if (topLevelMode && !tail.some((a) => a.startsWith("--mode"))) {
        tail = [`--mode=${topLevelMode}`, ...tail];
      }
      // Same for -m/--model: `dirgha -m <model> chat "..."` parses -m at the top
      // level, so without this the subcommand silently falls back to the stored
      // default model (and that default's provider). Only forward to subcommands
      // that accept --model via parseFlags so positional-op commands like
      // `keys list`, `cost today`, `sessions list`, `compact`, and
      // `import-session` never mistake `--model=...` for their first argument.
      const MODEL_FLAG_SUBCOMMANDS = new Set(["chat", "ask", "run", "resume", "loop", "eval"]);
      const topLevelModel =
        typeof flags.model === "string"
          ? flags.model
          : typeof flags.m === "string"
            ? flags.m
            : undefined;
      if (
        topLevelModel &&
        MODEL_FLAG_SUBCOMMANDS.has(cmd.name) &&
        !tail.some((a) => a === "-m" || a === "--model" || a.startsWith("--model=") || a.startsWith("-m="))
      ) {
        tail = [`--model=${topLevelModel}`, ...tail];
      }
      let code = 1;
      try {
        code = await cmd.run(tail, { cwd: cwd() });
      } catch (err) {
        code = await reportFatalError(err, {
          json: flags.json === true || tail.some((arg) => arg === "--json"),
        });
      }
      // Telemetry — only sends when user opted in via `dirgha telemetry
      // enable`. We cap the wait at 1s so a slow Posthog response (cold
      // DNS, lossy link) never blocks the user. Opt-out users pay zero
      // latency: the sender returns immediately when config.enabled is
      // false. Events that don't land within 1s drop silently — the
      // sender's internal 8s budget keeps the request alive in case
      // Node's event loop survives long enough for it to flush.
      // Inert invocations skip telemetry too (T-395): inspecting local state
      // must not import the sender graph or trigger unrelated network work.
      if (!inertScoped) {
        try {
          const { trackCommand } = await import("../telemetry/sender.js");
          await Promise.race([
            trackCommand(verb, PKG_VERSION),
            new Promise((r) => setTimeout(r, 1000)),
          ]);
        } catch {
          /* telemetry must never affect the user's command */
        }
      }
      // Drain instead of exit(code): a forced exit races async handle
      // teardown (in-flight fetches, audit appends) and trips the Windows
      // libuv UV_HANDLE_CLOSING assertion (-1073740791) — seen on
      // `update`/`ping`. Same pattern as the prompt-error path below:
      // set exitCode and return so handles close, then let the loop empty.
      // The unref'd deadline only fires if stray handles would otherwise
      // hold the process open — normal drains exit long before it. 6s
      // exceeds the startup update-check's own AbortSignal.timeout(5000)
      // (update-check.ts), so that fetch settles on its own first and the
      // deadline never cuts across known in-flight work.
      process.exitCode = code;
      const drainDeadline = setTimeout(() => process.exit(code), 6000);
      drainDeadline.unref();
      return;
      }
    }
  }

  // Only the prompt path below parses global options. A dispatched verb
  // receives its raw argv tail and validates its own command options.

  // Stage-1 startup services run first (T-395): BYOK hydration must precede
  // config/provider resolution on the prompt path, as it did when Stage 1
  // was unconditional.
  await ensureStage1();
  const { loadConfig } = await import("./config.js");
  const { resolveModulesConfig } =
    await import("../safety/modules-config.js");
  const { createRuntimePermissionEngine } =
    await import("../safety/lokahi-runtime.js");
  const { createDefaultGuardDecisionLog } =
    await import("../safety/guard/default-log.js");
  const { compactionBudgetFor, contextWindowFor, resolveModelAlias } =
    await import("../intelligence/prices.js");
  const { resolveRoleModel } = await import("../intelligence/role-models.js");
  const { appendStepCost } = await import("../intelligence/cost-ledger.js");
  const { ProviderRegistry } = await import("../providers/index.js");
  const { createSessionStore } = await import("../context/session.js");
  const { builtInTools, createToolExecutor, createToolRegistry } =
    await import("../tools/index.js");
  const { drainBackgroundShellNotifications } =
    await import("../tools/shell-bg.js");
  const { drainSubagentReports } =
    await import("../subagents/reports.js");
  const { createCliModuleHost } = await import("../modules/runtime.js");
  const { receiptIdForToolCall, receiptInputsFromMetadata } =
    await import("../evidence/index.js");
  const { resolveSandboxPolicy } =
    await import("../safety/sandbox/policy.js");
  const { createEventStream } = await import("../kernel/event-stream.js");
  const { runAgentLoop } = await import("../kernel/agent-loop.js");
  const { builtinSlashCommands } = await import("./slash/index.js");
  const { renderStreamingEvents } = await import("../tui/renderer.js");
  const { runInteractive } = await import("./interactive.js");
  const { registerSession, closeSession } =
    await import("../state/index.js");
  const { appendAudit } = await import("../audit/writer.js");
  const { buildAgentHooksFromConfig } =
    await import("../hooks/config-bridge.js");
  const { createErrorClassifier } =
    await import("../intelligence/error-classifier.js");
  const { createCompactionTransform, compactionConfigFields } =
    await import("../context/compaction.js");
  const { ProgressLedgerTracker } =
    await import("../context/progress-ledger.js");
  const { loadProjectPrimer, composeSystemPrompt } =
    await import("../context/primer.js");
  const { loadAutoMemoryContext, makeTurnMemoryNote, recordAutoMemory } =
    await import("../context/auto-memory.js");
  const { loadSoul } = await import("../context/soul.js");
  const { ledgerScope, renderLedgerContext } =
    await import("../context/ledger.js");
  const { modePreamble, resolveMode, isAutoApprove } =
    await import("../context/mode.js");
  const { enforceMode, composeHooks } =
    await import("../context/mode-enforcement.js");
  const { loadSkills } = await import("../skills/loader.js");
  const { matchSkills } = await import("../skills/matcher.js");
  const { injectSkills } = await import("../skills/runtime.js");
  const { createTracerFromEnv, defaultCostLedgerPath } =
    await import("../observability/config.js");
  const { createCostLedger } = await import("../observability/ledger.js");

  const config = await loadConfig(cwd());
  if (config.localBaseUrl && !process.env["LLAMACPP_URL"]) {
    process.env["LLAMACPP_URL"] = config.localBaseUrl;
  }
  {
    const { parseLoopGuardFlags, parseProviderTimeoutFlag } = await import(
      "./headless-options.js"
    );
    const loopGuardFlags = parseLoopGuardFlags(flags);
    for (const message of loopGuardFlags.errors) {
      process.stderr.write(`[dirgha] warn: ${message}; ignoring\n`);
    }
    if (Object.keys(loopGuardFlags.loopGuard).length > 0) {
      config.loopGuard = {
        ...(config.loopGuard ?? {}),
        ...loopGuardFlags.loopGuard,
      };
    }
    const providerTimeoutFlag = parseProviderTimeoutFlag(flags);
    if (providerTimeoutFlag.error) {
      process.stderr.write(`[dirgha] warn: ${providerTimeoutFlag.error}; ignoring\n`);
    } else if (providerTimeoutFlag.timeoutMs !== undefined) {
      config.providerTimeoutMs = providerTimeoutFlag.timeoutMs;
    }
  }

  // Accessibility & theme resolution. `--theme` is validated here so a
  // typo fails loudly instead of silently falling back to dark. Plain and
  // reduced-motion config keys are mirrored into env vars for modules that
  // only read the environment (style(), SpinnerGlyph, renderers).
  {
    const { listThemes } = await import("../tui/theme.js");
    if (typeof flags.theme === "string") {
      const available = listThemes();
      if (!available.includes(flags.theme as (typeof available)[number])) {
        process.stderr.write(
          `dirgha: unknown --theme "${flags.theme}". Valid: ${available.join(", ")}\n`,
        );
        exit(1);
      }
      config.theme = flags.theme as import("./config.js").DirghaConfig["theme"];
    }
    if (config.screenReaderMode === true) {
      process.env["DIRGHA_PLAIN"] = "1";
    }
    if (config.reducedMotion === true) {
      process.env["DIRGHA_REDUCED_MOTION"] = "1";
    }
  }

  // Resolve optional stack modules (Lokahi, Arniko, Ahimsa, GPU Cloud Market)
  // and enforce Enterprise Org Policy Lock (/etc/dirgha/policy.json) if present.
  const moduleRes = resolveModulesConfig({
    profile: config.profile,
    configured: config.modules,
    flags,
  });
  for (const warn of moduleRes.warnings) {
    process.stderr.write(`[dirgha] warning: ${warn}\n`);
  }
  if (moduleRes.errors.length > 0) {
    for (const err of moduleRes.errors) {
      process.stderr.write(`[dirgha] policy error: ${err}\n`);
    }
    exit(1);
  }
  config.profile = moduleRes.profile;
  config.modules = moduleRes.modules;

  // Opt-in LSP: --lsp / --no-lsp override config; manager is disabled unless
  // config.lsp.enabled is true. Notices are printed at most once per server.
  if (flags.lsp === true) {
    config.lsp = { ...(config.lsp ?? {}), enabled: true };
  }
  if (flags["no-lsp"] === true) {
    config.lsp = { ...(config.lsp ?? {}), enabled: false };
  }
  const { configureLsp, renderLspContext, getLspManager } = await import(
    "../lsp/index.js"
  );
  configureLsp(config.lsp, {
    cwd: cwd(),
    onNotice: (msg) => process.stderr.write(`${msg}\n`),
  });

  const guardLog = createDefaultGuardDecisionLog();
  const permissionEngine = createRuntimePermissionEngine({
    cwd: cwd(),
    extraRoots: extraWorkspaceRoots,
    modules: config.modules,
    guardLog,
    onAdvisory: (msg) => {
      process.stderr.write(`${msg}\n`);
    },
  });

  // CLI-level overrides for flags that affect interactive mode too.
  // `--yolo` is the most surface-level form of "skip every approval",
  // more discoverable than `DIRGHA_MODE=yolo`.
  //
  // FIX 2026-05-08: also set DIRGHA_MODE in the process env so that
  // `interactive.ts`'s `resolveMode()` (which reads env first, then
  // stored config) picks up the flag. Without this, `dirgha --yolo`
  // dropped into interactive mode at the wrong mode and every tool
  // call still hit the ApprovalBus.
  if (flags.yolo === true) {
    config.mode = "yolo";
    process.env["DIRGHA_MODE"] = "yolo";
  }
  if (
    typeof flags.mode === "string" &&
    (["plan", "act", "yolo", "verify", "ask"] as const).includes(
      flags.mode as Mode,
    )
  ) {
    config.mode = flags.mode as Mode;
    process.env["DIRGHA_MODE"] = flags.mode as Mode;
  }
  const explicitModel =
    typeof flags.model === "string"
      ? flags.model
      : typeof flags.m === "string"
        ? flags.m
        : undefined;
  const { resolveModelFlag } = await import("./model-flag.js");
  const resolvedModel =
    explicitModel !== undefined
      ? resolveModelFlag(explicitModel)
      : { model: resolveModelAlias(config.model) };
  if (resolvedModel.error) {
    process.stderr.write(`${resolvedModel.error}\n`);
    exit(2);
  }
  const model = resolvedModel.model;
  if (explicitModel !== undefined) {
    const { recordRecentModel } = await import("../intelligence/recent-models.js");
    void recordRecentModel(model).catch(() => undefined);
  }
  // Propagate the resolved --model flag back into config so that the Ink
  // TUI (which reads props.config.model for its initial state, status bar,
  // and remote-config hasDefault guard) uses the CLI-supplied model rather
  // than the stored config default. Without this, `dirgha --model X` shows
  // and uses the config default inside the TUI.
  config.model = model;
  const json = flags.json === true;
  const print = flags.print === true;
  const system =
    typeof flags.system === "string"
      ? flags.system
      : typeof flags.s === "string"
        ? flags.s
        : undefined;
  const maxTurns =
    typeof flags["max-turns"] === "string"
      ? Number.parseInt(flags["max-turns"], 10)
      : config.maxTurns;
  const numericFlag = (name: string): number | undefined => {
    const raw = flags[name];
    if (typeof raw !== "string") return undefined;
    const n = Number(raw);
    return Number.isFinite(n) && n >= 0 ? n : undefined;
  };
  const maxTokens = numericFlag("max-tokens");
  const maxToolCalls = numericFlag("max-tool-calls");
  const maxCostUsd = numericFlag("max-cost-usd");
  const maxSandboxCalls = numericFlag("max-sandbox-calls");
  const maxSandboxMs = numericFlag("max-sandbox-ms");
  const budgetCaps = {
    ...(maxTokens !== undefined ? { maxTokens } : {}),
    ...(maxToolCalls !== undefined ? { maxToolCalls } : {}),
    ...(maxCostUsd !== undefined ? { maxCostUsd } : {}),
    ...(maxSandboxCalls !== undefined ? { maxSandboxCalls } : {}),
    ...(maxSandboxMs !== undefined ? { maxSandboxMs } : {}),
  };
  const hasBudgetCaps = Object.keys(budgetCaps).length > 0;

  const providers = new ProviderRegistry(
    config.providerTimeoutMs !== undefined
      ? { timeoutMs: config.providerTimeoutMs }
      : {},
  );
  const sessions = createSessionStore();

  // Load MCP servers lazily: defer spawning child processes until the first
  // tool execution. Spawning MCP servers (npx downloads, handshakes, tool
  // listing) is the #1 startup latency contributor. Instead of blocking the
  // TUI mount, we attach a lazy loader that resolves tools on first use.
  //
  // Persistent servers from ~/.dirgha/mcp.json are merged in first so
  // connections made via `/mcp connect` survive session restarts.
  // config.mcpServers (from ~/.dirgha/config.json or project config)
  // takes precedence over the persistent registry for the same name.
  const allTools = [...builtInTools];
  let mcpShutdown: () => Promise<void> = async () => {};
  let mcpLazyLoaded = false;
  const lazyLoadMcp = async (): Promise<void> => {
    if (mcpLazyLoaded) return;
    mcpLazyLoaded = true;
    if (flags["no-mcp"] === true) return;
    try {
      const { resolveConfiguredMcpSpecs } = await import("./headless-mcp.js");
      const { specs, warnings } = await resolveConfiguredMcpSpecs({
        cwd: cwd(),
        config,
      });
      for (const warning of warnings) {
        process.stderr.write(`warning: ${warning}\n`);
      }
      if (Object.keys(specs).length > 0) {
        const { loadMcpServers } = await import("../mcp/loader.js");
        const mcp = await loadMcpServers(specs, {
          onWarn: (msg) => { process.stderr.write(`warning: ${msg}\n`); },
        });
        for (const tool of mcp.tools) {
          registry.register(tool);
        }
        mcpShutdown = mcp.shutdown;
      }
    } catch (err) {
      process.stderr.write(`warning: MCP lazy-load failed: ${err instanceof Error ? err.message : String(err)}\n`);
    }
  };
  const registry = createToolRegistry(allTools);
  // Wrap the registry's get() to trigger lazy MCP load on first tool lookup.
  // This ensures the first tool call waits for MCP servers, but startup
  // (TUI mount, config read, session create) never blocks on them.
  // Promise the executor can await when a tool isn't found, so the first
  // MCP tool call doesn't return "not registered" before lazy load finishes.
  let mcpLoadResolve: () => void;
  const mcpLoadPromise = new Promise<void>((resolve) => {
    mcpLoadResolve = resolve;
  });
  const origGet = registry.get.bind(registry);
  registry.get = (name: string) => {
    if (!mcpLazyLoaded) {
      lazyLoadMcp()
        .then(() => { mcpLoadResolve(); })
        .catch(() => { mcpLoadResolve(); });
    } else {
      // MCP already loaded (e.g. fire-and-forget finished before first tool
      // call) — resolve immediately so the executor doesn't hang.
      mcpLoadResolve();
    }
    return origGet(name);
  };
  // `exit` fires synchronously — async operations (like mcpShutdown) cannot
  // complete there. Register on SIGTERM/SIGINT instead so we can await the
  // shutdown promise before the process terminates.
  const mcpShutdownOnSignal = (code: number): void => {
    Promise.race([
      mcpShutdown(),
      new Promise<void>((r) => setTimeout(r, 5000)),
    ]).finally(() => process.exit(code));
  };
  process.once("SIGTERM", () => mcpShutdownOnSignal(143));
  process.once("SIGINT", () => mcpShutdownOnSignal(130));

  // Subagent dispatch: register `task` so the model can spawn a fresh
  // agent for a sub-goal. Built lazily so the
  // delegator can capture the now-finalised registry + provider.
  const { SubagentDelegator } = await import("../subagents/delegator.js");
  const { createTaskTool } = await import("../tools/task.js");
  // Provider is constructed below; capture via closure so the tool sees
  // the same one. Re-pulled fresh inside execute() so failover swaps work.
  const taskDelegatorRef: {
    current: InstanceType<typeof SubagentDelegator> | null;
  } = { current: null };
  registry.register(
    createTaskTool({
      delegate: async (req) => {
        if (!taskDelegatorRef.current)
          throw new Error(
            "subagent delegator not initialised — the task tool requires an active provider session. " +
              "This should not happen in normal usage; if you see this, the CLI started before " +
              "the provider was resolved. Try restarting or submitting your first prompt first.",
          );
        return taskDelegatorRef.current.delegate(req);
      },
    } as InstanceType<typeof SubagentDelegator>),
  );

  let prompt = positionals.join(" ").trim();
  if (!prompt && !stdin.isTTY) prompt = (await readAllStdin()).trim();

  // Top-level session continuity: `--continue` picks the most recently
  // updated session, `--session <id>` names one (alias of `--resume <id>`).
  const resumeFlag =
    typeof flags["session"] === "string"
      ? flags["session"]
      : typeof flags["resume"] === "string"
        ? flags["resume"]
        : null;
  const continueFlag = flags["continue"] === true;
  let resumeId: string | null = resumeFlag;
  let resumeMessages: Message[] | undefined;
  if (continueFlag && resumeFlag) {
    process.stderr.write("dirgha: use either --continue or --session <id>, not both\n");
    exit(2);
  }
  if (continueFlag || resumeFlag) {
    const { resolveContinuity } = await import("./session-continuity.js");
    const resolved = await resolveContinuity(
      continueFlag ? { continue: true } : { session: resumeFlag! },
      sessions,
    );
    if (!resolved.ok) {
      process.stderr.write(`dirgha: ${resolved.error}\n`);
      exit(2);
    }
    resumeId = resolved.sessionId;
    resumeMessages = resolved.history.filter(
      (message) => message.role === "user" || message.role === "assistant",
    );
  }

  if (!prompt) {
    if (print || json) {
      printHelp();
      exit(1);
    }
    // First-run wizard: if the user has no BYOK keys saved AND no
    // hosted token, auto-launch the three-step setup flow. The wizard
    // itself prints CI-safe help when stdin is non-TTY.
    const { isCleanMode } = await import("./clean-mode.js");
    if (stdin.isTTY && !isCleanMode() && (await isFirstRun())) {
      const { runWizard } = await import("./flows/wizard.js");
      const code = await runWizard([]);
      // If they completed setup, fall through into the REPL so they
      // can immediately use what they just configured. Otherwise exit.
      if (code !== 0) exit(code);
    }
    // Ink TUI is the default interactive renderer. Three escape hatches:
    //   1. DIRGHA_NO_INK=1                — explicit user opt-out (CI, tmp).
    //   2. Non-TTY stdin                  — piped input, can't drive ink.
    //   3. Windows legacy console (auto)  — cmd.exe / PowerShell-ISE
    //      drop Backspace + arrow keys via ink's raw-mode handling. We
    //      detect WT_SESSION (Windows Terminal), ConEmuANSI, or
    //      TERM_PROGRAM=vscode and only use ink when one is present.
    //      Override with DIRGHA_FORCE_INK=1 if the user knows their
    //      console actually works.
    const { isPlainMode } = await import("../tui/plain.js");
    const plain = isPlainMode(config);
    const explicitNoInk = process.env["DIRGHA_NO_INK"] === "1";
    const explicitForceInk = process.env["DIRGHA_FORCE_INK"] === "1";
    const onWindowsLegacy =
      process.platform === "win32" &&
      !process.env["WT_SESSION"] &&
      process.env["ConEmuANSI"] !== "ON" &&
      process.env["TERM_PROGRAM"] !== "vscode";
    const autoFallbackToReadline = onWindowsLegacy && !explicitForceInk;
    // Plain/screen-reader mode always uses the linear readline path: Ink
    // repaints frames and would break screen-reader line flow.
    const useInk = !plain && !explicitNoInk && !autoFallbackToReadline && stdin.isTTY;
    if (autoFallbackToReadline && !explicitNoInk && !plain) {
      // Surface the swap so the user knows why the UI looks different.
      stdout.write(
        "\x1b[33mNote:\x1b[0m Windows legacy console detected — using readline mode.\n" +
          "      For the full Ink TUI, run inside Windows Terminal, the VS Code terminal,\n" +
          "      or set \x1b[36mDIRGHA_FORCE_INK=1\x1b[0m to override.\n\n",
      );
    }
    if (useInk) {
      const slashCommands = builtinSlashCommands.map((c) => ({
        name: c.name,
        description: c.description,
        ...(c.aliases !== undefined ? { aliases: c.aliases } : {}),
      }));
      // Initialise the subagent delegator now that provider + registry are
      // ready. This must happen before runInkTUI() because the TUI path
      // returns early (line ~395) and never reaches the non-interactive
      // initialisation below, leaving taskDelegatorRef.current = null.
      taskDelegatorRef.current = new SubagentDelegator({
        registry,
        providers,
        defaultModel: model,
        cwd: cwd(),
        parentSessionId: randomUUID(),
      });
      // Mount banner — emitted to stdout before Ink mounts so the
      // terminal shows activity immediately. On Windows the readline→ink
      // raw-mode handoff takes 1-2s during which nothing renders; without
      // this banner the user sees a blank screen and assumes the app froze.
      // The line is overdrawn instantly when ink mounts.
      stdout.write("\n  Launching dirgha…\n");
      // Kick off ledger read in parallel — don't block TUI mount on it.
      // The ledger context resolves into the TUI before the first agent
      // turn, so the system prompt always includes it even if it arrives
      // a few hundred ms after ink mounts.
      const inkLedgerPromise = renderLedgerContext(ledgerScope("default"))
        .then((ctx) => ctx ?? undefined)
        .catch(() => undefined);
      const inkLspPromise = renderLspContext(cwd(), {
        ...(config.lsp?.maxFiles !== undefined
          ? { maxFiles: config.lsp.maxFiles }
          : {}),
      }).catch(() => "");
      // Fire Ink mount immediately with a pending ledger promise.
      // runInkTUI resolves it inline before composing the system prompt.
      const { runInkTUI } = await import("../tui/ink/index.js");
      const inkPromise = runInkTUI({
        registry,
        providers,
        sessions,
        config,
        cwd: cwd(),
        systemPrompt: system,
        ...(resumeMessages && resumeMessages.length > 0
          ? { initialMessages: resumeMessages }
          : {}),
        slashCommands,
        ledgerContext: inkLedgerPromise,
        lspContext: inkLspPromise,
        guardLog,
      });
      await inkPromise;
      await Promise.race([
        getLspManager().shutdown(),
        new Promise((r) => setTimeout(r, 1500)),
      ]).catch(() => {});
    } else {
      taskDelegatorRef.current = new SubagentDelegator({
        registry,
        providers,
        defaultModel: model,
        cwd: cwd(),
        parentSessionId: randomUUID(),
      });
      await runInteractive({
        registry,
        providers,
        sessions,
        config,
        cwd: cwd(),
        systemPrompt: system,
        ...(resumeMessages && resumeMessages.length > 0
          ? { initialMessages: resumeMessages }
          : {}),
        taskDelegatorRef,
        guardLog,
        writableRoots: toolWritableRoots,
        extraRoots: extraWorkspaceRoots,
      });
      await Promise.race([
        getLspManager().shutdown(),
        new Promise((r) => setTimeout(r, 1500)),
      ]).catch(() => {});
    }
    return;
  }

  const sessionId = resumeId ?? randomUUID();
  const events = createEventStream();
  if (json) {
    events.subscribe((ev) => {
      stdout.write(`${JSON.stringify(ev)}\n`);
    });
  } else {
    const { createPlainRenderer, isPlainMode } = await import("../tui/plain.js");
    events.subscribe(
      isPlainMode(config)
        ? createPlainRenderer({ showThinking: config.showThinking })
        : renderStreamingEvents({ showThinking: config.showThinking }),
    );
  }

  // Persist the session: open the JSONL file up front so subsequent
  // `dirgha export-session` / `import-session` / `resume` work, and
  // so `dirgha stats` sees real message + token counts. Mirrors what
  // `runInteractive` already does for the readline path.
  const session = await sessions.create(sessionId);
  // Register in unified state index (fire-and-forget, never blocks).
  void registerSession(sessionId, model);
  const sessionTs = (): string => new Date().toISOString();
  let lastStepModel = model;
  // Per-step ledger: `step_cost` carries the actual provider/model (including
  // role overrides), token usage, and honest pricing status. Persist one
  // session usage entry and one ledger row per step so totals reconcile.
  events.subscribe(async (ev) => {
    try {
      if (ev.type === "step_cost") {
        lastStepModel = ev.model;
        await session.append({
          type: "usage",
          ts: sessionTs(),
          usage: {
            inputTokens: ev.inputTokens,
            outputTokens: ev.outputTokens,
            cachedTokens: ev.cachedTokens,
            costUsd: ev.costUsd ?? 0,
          },
        });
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
  let governedModules: Awaited<ReturnType<typeof createCliModuleHost>> = null;
  const pendingEvidenceWrites = new Set<Promise<void>>();
  const flushEvidenceWrites = async (): Promise<void> => {
    while (pendingEvidenceWrites.size > 0) {
      await Promise.allSettled([...pendingEvidenceWrites]);
    }
  };
  const queueEvidenceCapture = (event: { id: string; metadata?: unknown }): void => {
    if (!governedModules || !event.metadata) return;
    const receiptInputs = receiptInputsFromMetadata(
      event.metadata,
      receiptIdForToolCall(sessionId, event.id),
    );
    if (!receiptInputs) return;
    const write = (async (): Promise<void> => {
      const [{ EvidenceLedger, evidenceLedgerPath }, { getOrCreateAuditKeyPair }] =
        await Promise.all([
          import("../evidence/index.js"),
          import("../gateway/interceptor.js"),
        ]);
      const keyPair = getOrCreateAuditKeyPair(cwd());
      const ledger = new EvidenceLedger(evidenceLedgerPath(cwd()));
      await ledger.append(
        receiptInputs,
        keyPair.privateKey,
        `dirgha-cli:${keyPair.pubKeyHex.slice(0, 16)}`,
      );
    })().catch((error) => {
      console.error(
        `[evidence] failed to persist receipt for ${event.id}:`,
        error instanceof Error ? error.message : String(error),
      );
    });
    pendingEvidenceWrites.add(write);
    void write.finally(() => pendingEvidenceWrites.delete(write));
  };

  // Audit writer: produce entries the `dirgha audit` reader can show.
  // Tool executions, errors, and end-of-turn are the high-signal ones.
  events.subscribe((ev) => {
    if (ev.type === "tool_exec_end") {
      queueEvidenceCapture(ev);
      void appendAudit({
        kind: "tool",
        actor: sessionId,
        summary: `${ev.id} ${ev.isError ? "error" : "done"} ${ev.durationMs}ms`,
        toolId: ev.id,
        isError: ev.isError,
        durationMs: ev.durationMs,
      });
    } else if (ev.type === "agent_end") {
      void appendAudit({
        kind: "turn-end",
        actor: sessionId,
        summary: `model=${lastStepModel} stop=${ev.stopReason} in=${ev.usage.inputTokens} out=${ev.usage.outputTokens}`,
        model: lastStepModel,
        stopReason: ev.stopReason,
        usage: ev.usage,
      });
    } else if (ev.type === "error") {
      void appendAudit({
        kind: "error",
        actor: sessionId,
        summary: ev.message,
      });
    }
  });

  governedModules = await createCliModuleHost({
    cwd: cwd(),
    sessionId,
    agentVersion: PKG_VERSION,
  });
  // Resolve execution mode before building the executor so plan/verify/ask
  // enforcement lives inside the permission path (not only in hooks).
  let mode = await resolveMode();
  // CLI-level overrides for one-off mode flips. `--yolo` is the most
  // surface-level form of "skip every approval", more discoverable
  // than `DIRGHA_MODE=yolo`.
  if (flags.yolo === true) mode = "yolo" as Mode;
  if (
    typeof flags.mode === "string" &&
    (["plan", "act", "yolo", "verify", "ask"] as const).includes(
      flags.mode as Mode,
    )
  ) {
    mode = flags.mode as Mode;
  }
  const autoApprove = isAutoApprove(mode);
  const executor = createToolExecutor({
    registry,
    cwd: cwd(),
    writableRoots: toolWritableRoots,
    sessionId,
    permission: permissionEngine,
    guardLog,
    executionMode: mode,
    approvalMode: autoApprove ? "yolo" : "ask",
    // Config already folded the env layer (DIRGHA_SANDBOX_MODE /
    // DIRGHA_SANDBOX_NETWORK, which the --sandbox* flags above also set),
    // so resolve with an empty env: config is the top layer here.
    sandboxPolicy: resolveSandboxPolicy({
      mode: config.sandbox ?? "off",
      networkAllowed: config.sandboxNetworkAllowed,
      env: {},
    }),
    lazyLoadPromise: mcpLoadPromise,
    ...(governedModules
      ? {
          moduleHost: governedModules.host,
          actionContextBuilder: governedModules.actionContextBuilder,
        }
      : {}),
  });
  const sanitized = registry.sanitize({ descriptionLimit: 200 });

  // Boot context: mode preamble + project primer (DIRGHA.md or
  // CLAUDE.md, capped at 8 KB) + caller's --system text. Without
  // this, the agent has zero project awareness — it's the parity
  // matrix's #1 gap to close.
  // Audit: record session start so `dirgha audit search <model>` /
  // `audit list` can surface every dirgha invocation, not just turns.
  // Lives after mode-resolve so we can include it in the entry.
  void appendAudit({
    kind: "session-start",
    actor: sessionId,
    summary: `model=${model} mode=${mode} cwd=${cwd()}`,
    model,
    mode,
    cwd: cwd(),
  });
  const primer = loadProjectPrimer(cwd());
  const soul = loadSoul();
  // Don't inject git_state in one-shot mode — small / fast models
  // can fixate on the workspace state and answer about it instead of
  // the user's prompt. Interactive sessions still inject it because
  // the conversation context anchors the model on the actual goal.
  const ledgerCtx = await renderLedgerContext(ledgerScope("default"));
  const lspCtx = await renderLspContext(cwd(), {
    ...(config.lsp?.maxFiles !== undefined
      ? { maxFiles: config.lsp.maxFiles }
      : {}),
  }).catch(() => "");
  const autoMemoryCtx = await loadAutoMemoryContext({
    enabled: config.autoMemory === true,
    cwd: cwd(),
  });
  const composedSystem = composeSystemPrompt({
    soul: soul.text,
    modePreamble: modePreamble(mode),
    primer: primer.primer,
    autoMemoryContext: autoMemoryCtx,
    ledgerContext: ledgerCtx,
    lspContext: lspCtx,
    userSystem: system,
  });

  const messages: Message[] = [];
  // Load existing messages when resuming a session
  if (resumeId) {
    try {
      // Gated read: a resumed transcript is persisted memory and must pass the
      // same content gate as every other prompt-assembly path. Reading the
      // JSONL file directly here would bypass it.
      const entries = await session.replayAll();
      const loadedMsgs: Message[] = [];
      for (const entry of entries) {
        if (entry.type === "message") loadedMsgs.push(entry.message);
      }
      // Skip the original system+user to avoid duplication (replayed below)
      const skip = 2;
      messages.push(...loadedMsgs.slice(skip));
      process.stderr.write(`[resume] Loaded ${messages.length} prior messages from session ${sessionId}\n`);
    } catch (err) {
      process.stderr.write(`[resume] Could not load session: ${String(err)}\n`);
    }
  }
  messages.push({ role: "system", content: composedSystem });
  messages.push({ role: "user", content: prompt });

  // Append the user prompt before the turn so a crash mid-stream still
  // leaves a recoverable transcript prefix.
  await session.append({
    type: "message",
    ts: sessionTs(),
    message: { role: "user", content: prompt },
  });
  await session.append({
    type: "message",
    ts: sessionTs(),
    message: { role: "system", content: composedSystem },
  });

  // Skills: load all available; inject the ones whose triggers match
  // this turn's user prompt. Project-local skills override user skills
  // when names collide (loadSkills handles that). Skill bodies are
  // injected as a synthetic user message before the live prompt.
  const allSkills = await loadSkills({ cwd: cwd() });
  const matched = matchSkills(allSkills, {
    platform: "cli",
    userMessage: prompt,
  });

  // Provider construction can fail eagerly (e.g. ANTHROPIC_API_KEY
  // unset). We surface the error to the user — no silent auto-failover
  // to a different provider, since that has cost and subscription
  // implications the user must control.
  const activeModel = model;
  const provider = providers.forModel(model);
  const plannerResolution = resolveRoleModel(
    config.roleModels,
    activeModel,
    "planner",
  );
  const plannerProvider =
    plannerResolution.source === "role"
      ? providers.forModel(plannerResolution.model)
      : provider;
  // Now that provider + activeModel are settled, instantiate the
  // delegator that the `task` tool delegate-shim references.
  taskDelegatorRef.current = new SubagentDelegator({
    registry,
    providers,
    defaultModel: activeModel,
    cwd: cwd(),
    parentSessionId: sessionId,
  });
  // Anchored progress ledger persisted at
  // ~/.dirgha/progress/<sessionId>/progress.json. Survives restart and is
  // embedded in every compacted summary.
  const progressLedger = await ProgressLedgerTracker.open({ sessionId });
  // Context-aware compaction: when the running history crosses the
  // output-budget-derived threshold (context window minus the reserve the
  // next answer needs) we summarise older history via the same provider and
  // replace the prefix with a structured summary + anchored progress ledger.
  // Keeps long sessions runnable without 400-context-overflow errors.
  const baseCompactionTransform = createCompactionTransform({
    ...compactionBudgetFor(activeModel),
    ...compactionConfigFields(config.compaction),
    summarizer: plannerProvider,
    summaryModel: plannerResolution.model,
    session,
    history: messages,
    getLedger: () => progressLedger.snapshot(),
    tools: sanitized.definitions,
    onCompact: (r): void => {
      const before = r.tokensBefore.toLocaleString();
      const after = r.tokensAfter.toLocaleString();
      const pct = Math.round((1 - r.tokensAfter / r.tokensBefore) * 100);
      process.stderr.write(
        `\n[compacted] ${before} → ${after} tokens (-${pct}%)\n`,
      );
      void appendAudit({
        kind: "compaction",
        actor: sessionId,
        summary: `${before} → ${after} (-${pct}%)`,
        tokensBefore: r.tokensBefore,
        tokensAfter: r.tokensAfter,
      });
    },
  });
  // Compose: compact first, then inject skills before the live user
  // message. Skill content is per-turn — it stays in the call view and is
  // never adopted into the loop's working history.
  const compactionTransform: (
    msgs: Message[],
    callOpts?: ContextTransformOptions,
  ) => Promise<ContextTransformResult> =
    matched.length > 0
      ? async (msgs, callOpts) => {
          const base = await baseCompactionTransform(msgs, callOpts);
          if (Array.isArray(base)) return injectSkills(base, matched);
          return {
            ...base,
            messages: injectSkills(base.messages, matched),
            history: base.history ?? base.messages,
          };
        }
      : baseCompactionTransform;

  // Hooks: compose mode enforcement (plan/verify block writes) with
  // user-config hooks. Order matters — mode enforcement runs first so
  // a "shell command blocked by policy" stays clear in the audit log.
  const userHooks = buildAgentHooksFromConfig(config);
  const composedHooks = composeHooks(enforceMode(mode), userHooks);
  const errorClassifier = createErrorClassifier();
  const tracer = createTracerFromEnv();
  const ledger = createCostLedger({ path: defaultCostLedgerPath() });
  const agentRun = runAgentLoop({
    sessionId,
    drainBackgroundShellNotifications: () => drainBackgroundShellNotifications(sessionId),
    drainSubagentReports: () => drainSubagentReports(sessionId),
    model: activeModel,
    messages,
    tools: sanitized.definitions,
    maxTurns,
    provider,
    fallbackModels: config.fallbackModels,
    providerFactory: (fbModel) => providers.forModel(fbModel),
    roleModels: config.roleModels,
    role: "writer",
    toolExecutor: executor,
    events,
    contextTransform: compactionTransform,
    contextLimit: contextWindowFor(activeModel),
    errorClassifier,
    autoApprove,
    session,
    progressLedger,
    ...(hasBudgetCaps ? { budget: budgetCaps } : {}),
    ...(config.loopGuard && Object.keys(config.loopGuard).length > 0
      ? { loopGuard: config.loopGuard }
      : {}),
    ...(tracer !== null ? { tracer } : {}),
    ledger,
    runId: sessionId,
    ...(composedHooks !== undefined ? { hooks: composedHooks } : {}),
  });
  // Governance cleanup covers success, provider errors, thrown failures and
  // every later stop-reason return. The default-off path keeps its old await.
  const activeGovernance = governedModules;
  const result = activeGovernance
    ? await agentRun.finally(async () => {
        await flushEvidenceWrites();
        await activeGovernance.shutdown();
      })
    : await agentRun;
  // v1.15.0: no mid-session runtime failover — model switches during a
  // running session cause confusion and inconsistent results. If the
  // provider returns a transient error the agent loop surfaces it as a
  // normal error and the caller can retry with a different model on the
  // next invocation. Construction-time failover (missing API key) is
  // still active because it never reaches the loop.
  if (result.stopReason === "error") {
    process.stderr.write(
      `\n[failed] ${activeModel} (turn ${result.turnCount})\n`,
    );
  }
  if (result.stopReason !== "error") {
    try {
      await recordAutoMemory(
        { enabled: config.autoMemory === true, cwd: cwd() },
        makeTurnMemoryNote(prompt, result.stopReason),
      );
    } catch {
      /* auto-memory write failures must not break the turn */
    }
  }
  try {
    session.close();
    // Awaited, bounded teardown — then return and let the event loop drain.
    // The previous fire-and-forget close + synchronous process.exit raced
    // async handle closes (sqlite/session/MCP) and crashed Windows libuv
    // (`UV_HANDLE_CLOSING` assertion) on the provider-error path (audit F3).
    await Promise.race([
      closeSession(sessionId),
      new Promise((r) => setTimeout(r, 2000)),
    ]);
    await Promise.race([
      mcpShutdown(),
      new Promise((r) => setTimeout(r, 2000)),
    ]);
    await Promise.race([
      getLspManager().shutdown(),
      new Promise((r) => setTimeout(r, 1500)),
    ]);
  } catch {
    /* best-effort */
  }
  if (!json) stdout.write("\n");
  if (result.stopReason === "error") {
    process.exitCode = 2;
    return;
  }
  if (result.stopReason === "max_turns") {
    process.stderr.write(
      `\n[max-turns] Limit reached after ${result.turnCount} turns · resume: dirgha --resume ${sessionId} "<prompt>"\n`,
    );
    process.exitCode = 75;
    return;
  }
  if (result.stopReason === "loop" || result.stopReason === "budget") {
    const detail =
      result.escalation?.message ??
      result.stopDetail?.reason ??
      result.budgetExceeded?.message ??
      result.stopReason;
    process.stderr.write(
      `\n[${result.stopReason}] ${detail} · checkpoint saved: dirgha --resume ${sessionId} "<prompt>"\n`,
    );
    process.exitCode = 75;
    return;
  }
}

async function isFirstRun(): Promise<boolean> {
  const { stat } = await import("node:fs/promises");
  const { homedir: getHomedir } = await import("node:os");
  const { join: pathJoin } = await import("node:path");
  const home = getHomedir();
  const candidates = [
    pathJoin(home, ".dirgha", "keys.json"),
    pathJoin(home, ".dirgha", "credentials.json"),
    pathJoin(home, ".dirgha", "config.json"),
  ];
  for (const p of candidates) {
    const exists = await stat(p)
      .then(() => true)
      .catch(() => false);
    if (exists) return false;
  }
  return true;
}

const MAX_STDIN_BYTES = 1 * 1024 * 1024; // 1 MB
const STDIN_TIMEOUT_MS = 30_000; // 30 s

function readAllStdin(): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: string[] = [];
    let total = 0;
    let capped = false;
    const timer = setTimeout(
      () => reject(new Error("stdin read timed out")),
      STDIN_TIMEOUT_MS,
    );
    stdin.setEncoding("utf8");
    stdin.on("data", (c: string | Buffer) => {
      if (capped) return;
      const s = typeof c === "string" ? c : c.toString("utf8");
      total += Buffer.byteLength(s, "utf8");
      if (total > MAX_STDIN_BYTES) {
        capped = true;
        clearTimeout(timer);
        stdin.pause();
        resolve(chunks.join(""));
        return;
      }
      chunks.push(s);
    });
    stdin.on("end", () => {
      clearTimeout(timer);
      resolve(chunks.join(""));
    });
    stdin.on("error", (e) => {
      clearTimeout(timer);
      reject(e);
    });
  });
}

function printHelp(): void {
  stdout.write(CLI_HELP);
}

// Suppress EPIPE/EIO — these occur when the user closes the terminal or
// pipes output to `head`. Without these guards every PTY close logs a
// crash and exits non-zero.
process.stdout.on("error", (e: NodeJS.ErrnoException) => {
  if (e.code === "EPIPE" || e.code === "EIO") process.exit(0);
});
process.stderr.on("error", () => {});
process.stdin.on("error", (e: NodeJS.ErrnoException) => {
  if (e.code === "EIO" || e.code === "EPIPE") process.exit(0);
});

// Restore terminal raw mode before crash exits so the shell is never left
// in a state where echoing and line-wrap are disabled.  This is a last-
// resort guard; normal exits go through readline's `close` event or the
// Ink `exit` handler which already do cleanup.  Idempotent — Ink's own
// `process.on("exit")` handler runs afterwards and is harmless here.
const _restoreRawModeOnCrash = (): void => {
  try {
    if (process.stdin.isTTY) process.stdin.setRawMode(false);
  } catch { /* best-effort */ }
};

process.on("uncaughtException", (e: NodeJS.ErrnoException) => {
  if (e.code === "EPIPE" || e.code === "EIO") process.exit(0);
  _restoreRawModeOnCrash();
  process.stderr.write(`\nuncaughtException: ${redactCliSecrets(e.stack ?? e.message)}\n`);
  process.exit(1);
});
process.on("unhandledRejection", (reason: unknown) => {
  _restoreRawModeOnCrash();
  const msg = reason instanceof Error ? (reason.stack ?? reason.message) : String(reason);
  process.stderr.write(`\nunhandledRejection: ${redactCliSecrets(msg)}\n`);
  process.exit(1);
});

rotateCrashLog();

main().catch(async (err: unknown) => {
  const code = await reportFatalError(err, {
    json: wantsJsonOutput(argv.slice(2)),
  });
  exit(code);
});

function rotateCrashLog(): void {
  const dir = join(homedir(), ".dirgha");
  const path = join(dir, "crash.log");
  try {
    if (!existsSync(path)) return;
    const info = statSync(path);
    // Rotate if > 5 MB
    if (info.size < 5 * 1024 * 1024) return;
    const rotated = `${path}.old`;
    // Keep last 200 entries — read only up to 6 MB to stay bounded.
    const MAX_READ = 6 * 1024 * 1024;
    if (info.size > MAX_READ) {
      writeFileSync(rotated, "", "utf8");
      writeFileSync(path, "", "utf8");
      return;
    }
    const raw = readFileSync(path, "utf8");
    const entries = raw.split("\n[").filter(Boolean);
    const kept = entries.slice(-200);
    const rebuilt =
      (kept[0]?.startsWith("[") ? kept[0] : `[${kept[0]}`) +
      kept
        .slice(1)
        .map((e: string) => `[${e}`)
        .join("");
    writeFileSync(rotated, raw, "utf8");
    writeFileSync(path, rebuilt, "utf8");
  } catch {
    /* best effort — crash log rotation is cosmetic */
  }
}
