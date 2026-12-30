/**
 * `dirgha modules` — list the Dirgha module map and honest local presence.
 *
 * The manifest (`modules.manifest.json` at the package root) is the single
 * source of truth for module ids, Dirgha display names, repository aliases,
 * status, recorded versions, licences and install hints. Detection only
 * reads files and scans PATH entries — it never executes a detected binary.
 *
 * Usage:
 *   dirgha modules [list] [--json]
 *   dirgha modules show <id> [--json]
 *   dirgha modules --help
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { accessSync, constants, existsSync, readFileSync, statSync } from "node:fs";
import { dirname, delimiter, join } from "node:path";
import { stdout, stderr } from "node:process";
import { fileURLToPath } from "node:url";
import { style, defaultTheme } from "../../tui/theme.js";
import { emitJson, fail, isJsonFlag, ok } from "../json.js";
import type { Subcommand } from "./index.js";
import { scienceEngineNote } from "./science.js";

export type ModuleStatus = "built-in" | "bundled" | "separate";

export interface ModuleDetect {
  kind: "builtin" | "file" | "command" | "none";
  path?: string;
  command?: string;
  env?: string;
}

export interface ModuleEntry {
  id: string;
  displayName: string;
  repoAlias: string;
  role: string;
  status: ModuleStatus;
  version: string | null;
  source: string | null;
  verifiedAt: string;
  license: string;
  install: string;
  detect: ModuleDetect;
  commands?: string[];
}

export interface ModulesManifest {
  schema: string;
  updatedAt: string;
  modules: ModuleEntry[];
}

export interface ModuleDetection {
  /** true = present, false = absent, null = not checkable without guessing. */
  installed: boolean | null;
  state: "installed" | "missing" | "unknown";
  /** Absolute path of a detected executable or artifact, when applicable. */
  path: string | null;
}

export interface DetectOptions {
  /** Package/repository root for file markers (defaults to package root). */
  root?: string;
  /** Injectable environment for tests. */
  env?: Record<string, string | undefined>;
  /** Injectable platform for tests. */
  platform?: NodeJS.Platform;
  /** Engine status line for `science`, which is launched rather than installed. */
  scienceNote?: string;
}

export interface ModuleReport extends ModuleEntry {
  installed: boolean | null;
  detection: ModuleDetection["state"];
  detectedPath: string | null;
  /** Where the module's runtime actually resolves to, when it is not a plain PATH hit. */
  note?: string;
}

/** Package root: src/cli/subcommands and dist/cli/subcommands are both 3 deep. */
export function packageRoot(): string {
  return join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
}

export function defaultManifestPath(): string {
  return join(packageRoot(), "modules.manifest.json");
}

/** Load and shape-check the canonical module manifest. */
export function loadModulesManifest(
  manifestPath: string = defaultManifestPath(),
): ModulesManifest {
  const raw = JSON.parse(readFileSync(manifestPath, "utf8")) as Partial<ModulesManifest>;
  if (!raw || raw.schema !== "dirgha.modules.v1" || !Array.isArray(raw.modules)) {
    throw new Error(`invalid module manifest at ${manifestPath}`);
  }
  return raw as ModulesManifest;
}

function isExecutableFile(path: string, platform: NodeJS.Platform): boolean {
  try {
    const stat = statSync(path);
    if (!stat.isFile()) return false;
    if (platform === "win32") return true;
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** Scan PATH for a command without executing it. */
export function findCommandOnPath(
  command: string,
  opts: { env?: Record<string, string | undefined>; platform?: NodeJS.Platform } = {},
): string | null {
  const env = opts.env ?? process.env;
  const platform = opts.platform ?? process.platform;
  const pathVar = env.PATH ?? env.Path ?? "";
  const names = platform === "win32" ? [`${command}.exe`, command] : [command];
  for (const rawDir of pathVar.split(delimiter)) {
    const dir = rawDir.trim().replace(/^"(.*)"$/, "$1");
    if (!dir) continue;
    for (const name of names) {
      const candidate = join(dir, name);
      if (isExecutableFile(candidate, platform)) return candidate;
    }
  }
  return null;
}

/** Detect local presence for one module from the manifest's detect hint. */
export function detectModule(
  mod: Pick<ModuleEntry, "detect">,
  opts: DetectOptions = {},
): ModuleDetection {
  const root = opts.root ?? packageRoot();
  const env = opts.env ?? process.env;
  const platform = opts.platform ?? process.platform;
  const detect = mod.detect;
  if (detect.kind === "builtin") {
    return { installed: true, state: "installed", path: null };
  }
  if (detect.kind === "file") {
    const candidate = join(root, detect.path ?? "");
    return existsSync(candidate)
      ? { installed: true, state: "installed", path: candidate }
      : { installed: false, state: "missing", path: null };
  }
  if (detect.kind === "command") {
    const override = detect.env ? env[detect.env]?.trim() : undefined;
    if (override) {
      return isExecutableFile(override, platform)
        ? { installed: true, state: "installed", path: override }
        : { installed: false, state: "missing", path: null };
    }
    const found = detect.command ? findCommandOnPath(detect.command, { env, platform }) : null;
    return found
      ? { installed: true, state: "installed", path: found }
      : { installed: false, state: "missing", path: null };
  }
  return { installed: null, state: "unknown", path: null };
}

export function reportModule(mod: ModuleEntry, opts: DetectOptions = {}): ModuleReport {
  const detection = detectModule(mod, opts);
  const note = mod.id === "science" ? opts.scienceNote : undefined;
  return {
    ...mod,
    installed: detection.installed,
    detection: detection.state,
    detectedPath: detection.path,
    ...(note ? { note } : {}),
  };
}

export function buildModulesReport(
  manifest: ModulesManifest = loadModulesManifest(),
  opts: DetectOptions = {},
): { schema: string; updatedAt: string; modules: ModuleReport[] } {
  return {
    schema: manifest.schema,
    updatedAt: manifest.updatedAt,
    modules: manifest.modules.map((mod) => reportModule(mod, opts)),
  };
}

function findModule(manifest: ModulesManifest, query: string): ModuleEntry | undefined {
  const needle = query.trim().toLowerCase();
  return manifest.modules.find((mod) =>
    mod.id.toLowerCase() === needle ||
    mod.displayName.toLowerCase() === needle ||
    mod.repoAlias.toLowerCase() === needle,
  );
}

function versionLabel(version: string | null): string {
  return version ?? "unknown";
}

function runList(json: boolean): number {
  const manifest = loadModulesManifest();
  const report = buildModulesReport(manifest, { scienceNote: scienceEngineNote() });
  if (json) {
    emitJson(ok(report));
    return 0;
  }
  stdout.write(
    `\n${style(defaultTheme.accent, "Dirgha modules")}  ` +
    `${style(defaultTheme.muted, `${manifest.schema} · updated ${manifest.updatedAt}`)}\n\n`,
  );
  const header =
    "ID".padEnd(14) +
    "MODULE".padEnd(38) +
    "STATUS".padEnd(11) +
    "VERSION".padEnd(10) +
    "INSTALLED".padEnd(12) +
    "LICENSE";
  stdout.write(`${style(defaultTheme.muted, header)}\n`);
  for (const mod of report.modules) {
    const rawState = mod.detection === "installed"
      ? "installed"
      : mod.detection === "missing"
        ? "missing"
        : "not checked";
    const state = mod.detection === "installed"
      ? style(defaultTheme.success, rawState.padEnd(12))
      : style(defaultTheme.muted, rawState.padEnd(12));
    stdout.write(
      mod.id.padEnd(14) +
      mod.displayName.padEnd(38) +
      mod.status.padEnd(11) +
      versionLabel(mod.version).padEnd(10) +
      state +
      `${mod.license}\n`,
    );
    if (mod.note) {
      stdout.write(`${style(defaultTheme.muted, `  ↳ ${mod.id}: ${mod.note}`)}\n`);
    }
  }
  stdout.write(
    `\n${style(defaultTheme.muted, "Run `dirgha modules show <id>` for alias, version source, licence and install hint.")}\n`,
  );
  return 0;
}

function runShow(query: string | undefined, json: boolean): number {
  if (!query) {
    if (json) {
      emitJson(fail("INVALID_ARGUMENT", "modules show requires a module id", "usage: dirgha modules show <id>"));
      return 1;
    }
    stderr.write("usage: dirgha modules show <id>\n");
    return 1;
  }
  const manifest = loadModulesManifest();
  const mod = findModule(manifest, query);
  if (!mod) {
    if (json) {
      emitJson(fail("NOT_FOUND", `module "${query}" is not in the module map`, "run \"dirgha modules\" to list modules"));
      return 1;
    }
    stderr.write(`module "${query}" is not in the module map\n`);
    return 1;
  }
  const report = reportModule(mod, { scienceNote: scienceEngineNote() });
  if (json) {
    emitJson(ok(report));
    return 0;
  }
  stdout.write(`\n${style(defaultTheme.accent, report.displayName)}\n`);
  stdout.write(`  id           ${report.id}\n`);
  stdout.write(`  repo alias   ${report.repoAlias}\n`);
  stdout.write(`  role         ${report.role}\n`);
  stdout.write(`  status       ${report.status}\n`);
  stdout.write(`  version      ${versionLabel(report.version)}${report.source ? ` (${report.source})` : ""}\n`);
  stdout.write(`  verified     ${report.verifiedAt}\n`);
  stdout.write(`  license      ${report.license}\n`);
  stdout.write(`  installed    ${report.detection}${report.detectedPath ? ` (${report.detectedPath})` : ""}\n`);
  stdout.write(`  install      ${report.install}\n`);
  if (report.note) stdout.write(`  engine       ${report.note}\n`);
  if (report.commands && report.commands.length > 0) {
    stdout.write(`  commands     ${report.commands.join(", ")}\n`);
  }
  stdout.write("\n");
  return 0;
}

function usage(): string {
  return [
    "usage:",
    "  dirgha modules [list] [--json]",
    "  dirgha modules show <id> [--json]",
    "",
    "Lists the canonical Dirgha module map from modules.manifest.json and",
    "reports honest local presence (file/PATH checks only; never executes a binary).",
    "`dirgha --modules` is an alias for `dirgha modules`.",
  ].join("\n");
}

export const modulesSubcommand: Subcommand = {
  name: "modules",
  aliases: ["module"],
  description: "List Dirgha modules, versions, licences and local presence",
  async run(argv: string[]): Promise<number> {
    const json = isJsonFlag(argv);
    const args = argv.filter((a) => a !== "--json");
    const [op, arg] = args;
    if (op === "--help" || op === "-h" || op === "help") {
      stdout.write(`${usage()}\n`);
      return 0;
    }
    if (!op || op === "list") return runList(json);
    if (op === "show" || op === "info") return runShow(arg, json);
    stderr.write(`unknown modules subcommand "${op}"\n${usage()}\n`);
    return 1;
  },
};
