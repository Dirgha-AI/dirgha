/**
 * Formatters (C-11): run a configured formatter over files the agent edits.
 *
 * The `formatter` config setting mirrors the opencode shape:
 *   - `true`  — every built-in formatter is enabled;
 *   - `false` — formatting is off (the default);
 *   - string[] — the per-formatter enable list (only these built-ins run);
 *   - object  — `enabled` (boolean | string[]) plus per-formatter overrides:
 *     `{ command?: string[], extensions?: string[], enabled?: boolean }`.
 *
 * A formatter command is spawned without a shell; `$FILE` in a custom command
 * is replaced by the file path, otherwise the path is appended.
 */

import { spawnSync } from "node:child_process";
import { extname } from "node:path";

export interface FormatterSpec {
  id: string;
  command: string[];
  extensions: string[];
}

export interface ResolvedFormatter extends FormatterSpec {
  enabled: boolean;
}

export interface FormatterOverride {
  enabled?: boolean;
  command?: string[];
  extensions?: string[];
}

export interface FormatterSetting {
  enabled?: boolean | string[];
  overrides?: Record<string, FormatterOverride>;
}

export type FormatterConfigValue = boolean | string[] | FormatterSetting;

export const BUILTIN_FORMATTERS: readonly FormatterSpec[] = [
  { id: "prettier", command: ["npx", "prettier", "--write"], extensions: [".js", ".jsx", ".ts", ".tsx", ".json", ".md", ".css", ".scss", ".html", ".yaml", ".yml"] },
  { id: "biome", command: ["npx", "biome", "format", "--write"], extensions: [".js", ".jsx", ".ts", ".tsx", ".json"] },
  { id: "rustfmt", command: ["rustfmt"], extensions: [".rs"] },
  { id: "gofmt", command: ["gofmt", "-w"], extensions: [".go"] },
  { id: "black", command: ["black"], extensions: [".py"] },
  { id: "clang-format", command: ["clang-format", "-i"], extensions: [".c", ".h", ".cc", ".cpp", ".hpp"] },
];

/** Resolve the `formatter` config value into the formatters that may run. */
export function resolveFormatterConfig(setting: FormatterConfigValue | undefined): ResolvedFormatter[] {
  if (setting === undefined || setting === false) return [];
  const enabledIds = Array.isArray(setting) ? setting : typeof setting === "object" && setting.enabled !== undefined && typeof setting.enabled !== "boolean" ? setting.enabled : null;
  const overrides = typeof setting === "object" && !Array.isArray(setting) ? (setting.overrides ?? {}) : {};
  const all = setting === true || enabledIds === null;
  const formatters: ResolvedFormatter[] = [];
  for (const spec of BUILTIN_FORMATTERS) {
    const override = overrides[spec.id];
    const enabled = override?.enabled ?? (all || (enabledIds ?? []).includes(spec.id));
    formatters.push({
      id: spec.id,
      command: override?.command ?? spec.command,
      extensions: override?.extensions ?? spec.extensions,
      enabled,
    });
  }
  return formatters;
}

/** The first enabled formatter whose extensions cover the file, or null. */
export function selectFormatter(filePath: string, formatters: readonly ResolvedFormatter[]): ResolvedFormatter | null {
  const ext = extname(filePath).toLowerCase();
  return formatters.find((f) => f.enabled && f.extensions.includes(ext)) ?? null;
}

export interface FormatResult {
  file: string;
  formatter: string | null;
  formatted: boolean;
  exitCode: number | null;
  error?: string;
}

type SpawnFn = (command: string, args: string[], cwd?: string) => { status: number | null; error?: Error };

const defaultSpawn: SpawnFn = (command, args, cwd) => {
  const result = spawnSync(command, args, { cwd, stdio: "ignore" });
  return result.error ? { status: result.status, error: result.error } : { status: result.status };
};

/** Argv for one formatter: `$FILE` is substituted where it appears, else appended. */
export function formatterArgv(command: readonly string[], filePath: string): string[] {
  const index = command.indexOf("$FILE");
  if (index === -1) return [...command, filePath];
  if (command.filter((part) => part === "$FILE").length !== 1) {
    throw new Error("formatter command may contain $FILE only once");
  }
  return command.map((part) => (part === "$FILE" ? filePath : part));
}

/** Run the formatter that covers `filePath`; a no-op when none is configured. */
export function runFormatter(
  filePath: string,
  formatters: readonly ResolvedFormatter[],
  opts: { cwd?: string; spawn?: SpawnFn } = {},
): FormatResult {
  const formatter = selectFormatter(filePath, formatters);
  if (!formatter) return { file: filePath, formatter: null, formatted: false, exitCode: null };
  const [command, ...args] = formatterArgv(formatter.command, filePath);
  if (!command) return { file: filePath, formatter: formatter.id, formatted: false, exitCode: null, error: "empty formatter command" };
  const run = opts.spawn ?? defaultSpawn;
  const result = run(command, args, opts.cwd);
  return {
    file: filePath,
    formatter: formatter.id,
    formatted: result.status === 0,
    exitCode: result.status,
    ...(result.error ? { error: result.error.message } : {}),
  };
}

/** Format every edited file in order; files with no matching formatter are skipped. */
export function formatEditedFiles(
  files: readonly string[],
  formatters: readonly ResolvedFormatter[],
  opts: { cwd?: string; spawn?: SpawnFn } = {},
): FormatResult[] {
  return files.map((file) => runFormatter(file, formatters, opts));
}
