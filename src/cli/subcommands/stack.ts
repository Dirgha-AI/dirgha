/**
 * `dirgha stack` — JSON stack manifest/lock resolution and diagnostics.
 *
 * Real service startup is intentionally outside this milestone. `up` only
 * supports --dry-run and never aliases the legacy development server.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { resolve } from "node:path";
import { stderr, stdout } from "node:process";
import type { Subcommand, SubcommandCtx } from "./index.js";
import { createLockfile, doctorStack, resolveStack, verifyLockfile } from "../../stack/index.js";
import {
  loadLockfile,
  loadModuleManifests,
  loadStackManifest,
  writeLockfile,
} from "../../stack/io.js";
import type { StackManifest, StackModuleManifest } from "../../stack/types.js";

const HELP = `Usage: dirgha stack <command> [options]

Commands:
  resolve <manifest.json> <modules.json> [--out <lock.json>]
      Resolve exact module versions/APIs and print the lockfile as JSON.
  verify <lock.json> <modules.json>
      Verify a lockfile against the available module manifests.
  doctor <manifest.json> <modules.json>
      Report compatibility and declared module health metadata as JSON.
  up <manifest.json> <modules.json> --dry-run
      Print the resolved startup plan without starting anything.

Options:
  --manifest <path>   Manifest path (alternative to the first positional).
  --modules <path>    Module registry path (alternative to the second positional).
  --lock <path>       Lockfile path for verify (alternative to the first positional).
  --out <path>        Write the resolved lockfile to this path.
  --json              Accepted for explicit machine-readable output; output is JSON by default.
  --help, -h          Show this help.

Manifests are JSON with stack "dirgha/1". YAML is not implemented yet.
Non-dry-run "dirgha stack up" is not implemented and exits non-zero.
`;

type StackFlags = Record<string, string | boolean>;

interface ParsedStackArgs {
  readonly positionals: string[];
  readonly flags: StackFlags;
  readonly errors: string[];
}

const VALUE_FLAGS = new Set(["manifest", "modules", "lock", "out"]);
const BOOLEAN_FLAGS = new Set(["dry-run", "json", "help", "h"]);

function parseStackArgs(argv: string[]): ParsedStackArgs {
  const positionals: string[] = [];
  const flags: StackFlags = {};
  const errors: string[] = [];

  for (let index = 0; index < argv.length; index++) {
    const argument = argv[index];
    if (argument === "--") {
      positionals.push(...argv.slice(index + 1));
      break;
    }
    if (argument === "-h") {
      flags.help = true;
      continue;
    }
    if (!argument.startsWith("--")) {
      positionals.push(argument);
      continue;
    }

    const equals = argument.indexOf("=");
    const name = argument.slice(2, equals >= 0 ? equals : undefined);
    const inlineValue = equals >= 0 ? argument.slice(equals + 1) : undefined;
    if (BOOLEAN_FLAGS.has(name)) {
      if (inlineValue !== undefined && inlineValue !== "true" && inlineValue !== "false") {
        errors.push(`--${name} expects true or false`);
      } else {
        flags[name] = inlineValue !== "false";
      }
      continue;
    }
    if (!VALUE_FLAGS.has(name)) {
      errors.push(`unknown option: --${name}`);
      continue;
    }

    const value = inlineValue ?? argv[index + 1];
    if (value === undefined || value.length === 0 || (!inlineValue && value.startsWith("--"))) {
      errors.push(`--${name} requires a path`);
      continue;
    }
    flags[name] = value;
    if (inlineValue === undefined) index++;
  }

  return { positionals, flags, errors };
}

function flagPath(flags: StackFlags, name: string): string | undefined {
  const value = flags[name];
  return typeof value === "string" ? value : undefined;
}

function absolutePath(cwd: string, path: string): string {
  return resolve(cwd, path);
}

function inputPaths(
  parsed: ParsedStackArgs,
): { manifestPath?: string; modulesPath?: string } {
  return {
    manifestPath: parsed.positionals[0] ?? flagPath(parsed.flags, "manifest"),
    modulesPath: parsed.positionals[1] ?? flagPath(parsed.flags, "modules"),
  };
}

function printJson(value: unknown): void {
  stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

function fail(error: unknown): number {
  stderr.write(`STACK_ERROR: ${error instanceof Error ? error.message : String(error)}\n`);
  return 1;
}

async function runResolve(parsed: ParsedStackArgs, ctx: SubcommandCtx): Promise<number> {
  if (parsed.positionals.length > 2) return fail("resolve accepts one manifest and one module registry");
  const paths = inputPaths(parsed);
  if (!paths.manifestPath || !paths.modulesPath) {
    return fail("usage: dirgha stack resolve <manifest.json> <modules.json> [--out <lock.json>]");
  }

  const manifest = await loadStackManifest(absolutePath(ctx.cwd, paths.manifestPath));
  const modules = await loadModuleManifests(absolutePath(ctx.cwd, paths.modulesPath));
  const lock = createLockfile(manifest, modules);
  const outPath = flagPath(parsed.flags, "out");
  if (outPath) await writeLockfile(absolutePath(ctx.cwd, outPath), lock);
  printJson(lock);
  return 0;
}

async function runVerify(parsed: ParsedStackArgs, ctx: SubcommandCtx): Promise<number> {
  if (parsed.positionals.length > 2) return fail("verify accepts one lockfile and one module registry");
  const lockPath = parsed.positionals[0] ?? flagPath(parsed.flags, "lock");
  const modulesPath = parsed.positionals[1] ?? flagPath(parsed.flags, "modules");
  if (!lockPath || !modulesPath) {
    return fail("usage: dirgha stack verify <lock.json> <modules.json>");
  }

  const lock = await loadLockfile(absolutePath(ctx.cwd, lockPath));
  const modules = await loadModuleManifests(absolutePath(ctx.cwd, modulesPath));
  const result = verifyLockfile(lock, modules);
  printJson(result);
  return result.ok ? 0 : 1;
}

async function runDoctor(parsed: ParsedStackArgs, ctx: SubcommandCtx): Promise<number> {
  if (parsed.positionals.length > 2) return fail("doctor accepts one manifest and one module registry");
  const paths = inputPaths(parsed);
  if (!paths.manifestPath || !paths.modulesPath) {
    return fail("usage: dirgha stack doctor <manifest.json> <modules.json>");
  }

  const manifest = await loadStackManifest(absolutePath(ctx.cwd, paths.manifestPath));
  const modules = await loadModuleManifests(absolutePath(ctx.cwd, paths.modulesPath));
  const report = doctorStack(manifest, modules);
  printJson(report);
  return report.ok ? 0 : 1;
}

function dryRunPlan(
  manifest: StackManifest,
  modules: readonly StackModuleManifest[],
): Record<string, unknown> {
  const resolution = resolveStack(manifest, modules);
  if (!resolution.ok) {
    return {
      ok: false,
      dryRun: true,
      stack: manifest.stack,
      profile: manifest.profile,
      modules: resolution.resolved,
      errors: resolution.errors,
    };
  }
  return {
    ok: true,
    dryRun: true,
    stack: manifest.stack,
    profile: manifest.profile,
    modules: resolution.resolved,
    policy: manifest.policy,
    evidence: manifest.evidence,
    controlPlane: manifest.controlPlane,
  };
}

async function runUp(parsed: ParsedStackArgs, ctx: SubcommandCtx): Promise<number> {
  if (parsed.flags["dry-run"] !== true) {
    stderr.write(
      "STACK_UP_NOT_IMPLEMENTED: real service startup is not implemented; use --dry-run\n",
    );
    return 2;
  }
  if (parsed.positionals.length > 2) return fail("up accepts one manifest and one module registry");
  const paths = inputPaths(parsed);
  if (!paths.manifestPath || !paths.modulesPath) {
    return fail("usage: dirgha stack up <manifest.json> <modules.json> --dry-run");
  }

  const manifest = await loadStackManifest(absolutePath(ctx.cwd, paths.manifestPath));
  const modules = await loadModuleManifests(absolutePath(ctx.cwd, paths.modulesPath));
  const plan = dryRunPlan(manifest, modules);
  printJson(plan);
  return plan.ok ? 0 : 1;
}

export const stackSubcommand: Subcommand = {
  name: "stack",
  description: "Resolve, verify and diagnose JSON stack manifests and lockfiles",
  async run(argv: string[], ctx: SubcommandCtx): Promise<number> {
    const parsed = parseStackArgs(argv);
    if (parsed.errors.length > 0) return fail(parsed.errors.join("; "));

    const command = parsed.positionals.shift();
    if (!command || command === "help" || parsed.flags.help === true || parsed.flags.h === true) {
      stdout.write(HELP);
      return 0;
    }

    try {
      if (command === "resolve") return await runResolve(parsed, ctx);
      if (command === "verify") return await runVerify(parsed, ctx);
      if (command === "doctor") return await runDoctor(parsed, ctx);
      if (command === "up") return await runUp(parsed, ctx);
      stderr.write(`Unknown stack subcommand: "${command}"\n${HELP}`);
      return 2;
    } catch (error) {
      return fail(error);
    }
  },
};
