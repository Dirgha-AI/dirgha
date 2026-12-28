/**
 * `dirgha completion <bash|zsh|fish>` — print a shell completion script.
 *
 * Pure string printing: no config, auth, provider, or network access,
 * so the dispatch in `main.ts` intentionally skips Stage-1 hydration
 * for this verb.
 *
 * The verb list is generated, never hand-copied: it is the sorted union
 * of the subcommand barrel manifest names + aliases (`./index.js`, the
 * same source dispatch uses) and the verbs named in the top-level help
 * text (`../help-text.js`). Two verbs live outside both: `completion`
 * itself, and `auth` (dispatched directly in `main.ts`, absent from the
 * manifest and help). If a future verb is added to the manifest or the
 * help, it appears here with no edit to this file.
 */
import { stdout, stderr } from "node:process";
import { CLI_HELP } from "../help-text.js";
import { SUBCOMMAND_MANIFEST } from "./index.js";
import { modelIdsForCompletion } from "../../intelligence/model-catalogue.js";
import type { Subcommand } from "./index.js";

export const SUPPORTED_SHELLS = ["bash", "zsh", "fish"] as const;
export type ShellName = (typeof SUPPORTED_SHELLS)[number];

/** Verb tokens in the "Subcommands:" section of the top-level help. */
function verbsFromHelpText(): string[] {
  const verbs = new Set<string>();
  let inSection = false;
  for (const line of CLI_HELP.split("\n")) {
    if (line.trim() === "Subcommands:") {
      inSection = true;
      continue;
    }
    if (!inSection) continue;
    if (line.trim() === "Options:") break;
    // Group headers ("Work:") and blank lines separate the index groups;
    // verb lines use exactly two-space indentation and wrapped descriptions
    // are indented further, so both are skipped here.
    if (!line.startsWith("  ") || line.startsWith("   ")) continue;
    const first = line.trim().split(/\s+/)[0] ?? "";
    for (const token of first.split("/")) {
      if (/^[a-z][a-z0-9-]*$/.test(token)) verbs.add(token);
    }
  }
  return [...verbs];
}

/**
 * Every completable verb: manifest names + aliases, help-text verbs,
 * plus the manifest/help-invisible top-level verbs `auth` and
 * `completion` (see module header).
 */
export const COMPLETION_VERBS: readonly string[] = [
  ...new Set<string>([
    ...SUBCOMMAND_MANIFEST.flatMap((entry) => [
      entry.name,
      ...(entry.aliases ?? []),
    ]),
    ...verbsFromHelpText(),
    "auth",
    "completion",
  ]),
].sort();

/** Model ids and aliases offered after `-m`/`--model` and `models info|default`. */
export const COMPLETION_MODELS: readonly string[] = modelIdsForCompletion();

const MODELS_SUBCOMMANDS = ["list", "default", "info", "refresh", "cache", "route"];

function generateBashCompletion(
  verbs: readonly string[],
  models: readonly string[],
): string {
  return [
    "# bash completion for dirgha",
    "_dirgha() {",
    '  local cur prev',
    '  cur="${COMP_WORDS[COMP_CWORD]}"',
    '  prev="${COMP_WORDS[COMP_CWORD-1]}"',
    `  local models="${models.join(" ")}"`,
    `  local model_subcommands="${MODELS_SUBCOMMANDS.join(" ")}"`,
    '  if [[ "$prev" == "-m" || "$prev" == "--model" ]]; then',
    '    COMPREPLY=( $(compgen -W "$models" -- "$cur") )',
    "    return 0",
    "  fi",
    '  if [[ "$cur" == --model=* ]]; then',
    '    COMPREPLY=( $(compgen -W "$models" -P "--model=" -- "${cur#--model=}") )',
    "    return 0",
    "  fi",
    '  if [[ "$prev" == "models" ]]; then',
    '    COMPREPLY=( $(compgen -W "$model_subcommands" -- "$cur") )',
    "    return 0",
    "  fi",
    '  if [[ "${COMP_WORDS[COMP_CWORD-2]}" == "models" && ( "$prev" == "info" || "$prev" == "default" ) ]]; then',
    '    COMPREPLY=( $(compgen -W "$models" -- "$cur") )',
    "    return 0",
    "  fi",
    `  COMPREPLY=( $(compgen -W "${verbs.join(" ")}" -- "$cur") )`,
    "}",
    "complete -F _dirgha dirgha",
    "",
  ].join("\n");
}

function generateZshCompletion(
  verbs: readonly string[],
  models: readonly string[],
): string {
  return [
    "#compdef dirgha",
    "",
    "_dirgha() {",
    "  local -a verbs models",
    `  verbs=(${verbs.map((v) => `"${v}"`).join(" ")})`,
    `  models=(${models.map((m) => `"${m}"`).join(" ")})`,
    '  local prev="${words[CURRENT-1]}"',
    '  if [[ "$prev" == "-m" || "$prev" == "--model" ]]; then',
    '    compadd -- "${models[@]}"',
    "    return",
    "  fi",
    '  if [[ "${words[CURRENT]}" == --model=* ]]; then',
    '    compadd -P "--model=" -- "${models[@]}"',
    "    return",
    "  fi",
    '  if [[ "$prev" == "models" ]]; then',
    `    _values 'models subcommand' ${MODELS_SUBCOMMANDS.join(" ")}`,
    "    return",
    "  fi",
    '  if [[ "${words[CURRENT-2]}" == "models" && ( "$prev" == "info" || "$prev" == "default" ) ]]; then',
    '    compadd -- "${models[@]}"',
    "    return",
    "  fi",
    "  _describe 'command' verbs",
    "}",
    "",
    "compdef _dirgha dirgha",
    "",
  ].join("\n");
}

function generateFishCompletion(
  verbs: readonly string[],
  models: readonly string[],
): string {
  return [
    "# fish completion for dirgha",
    `complete -c dirgha -n "__fish_use_subcommand" -a "${verbs.join(" ")}" -d "dirgha subcommand"`,
    'complete -c dirgha -n "__fish_use_subcommand" -a "--help" -d "Show help"',
    `complete -c dirgha -n "__fish_seen_subcommand_from models; and not __fish_seen_subcommand_from ${MODELS_SUBCOMMANDS.join(" ")}" -a "${MODELS_SUBCOMMANDS.join(" ")}" -d "models subcommand"`,
    `complete -c dirgha -s m -l model -x -a "${models.join(" ")}" -d "Model id or alias"`,
    `complete -c dirgha -n "__fish_seen_subcommand_from models; and __fish_seen_subcommand_from info default" -a "${models.join(" ")}" -d "Model id or alias"`,
    "",
  ].join("\n");
}

/** Shell completion script for `shell`, completing `verbs` and model ids. */
export function completionScript(
  shellName: ShellName,
  verbs: readonly string[] = COMPLETION_VERBS,
  models: readonly string[] = COMPLETION_MODELS,
): string {
  switch (shellName) {
    case "bash":
      return generateBashCompletion(verbs, models);
    case "zsh":
      return generateZshCompletion(verbs, models);
    case "fish":
      return generateFishCompletion(verbs, models);
  }
}

function usage(): string {
  return [
    "usage: dirgha completion <bash|zsh|fish>",
    "  Print a shell completion script that completes dirgha subcommands and",
    "  model ids (after -m/--model and `dirgha models info|default`).",
    "  bash:  eval \"$(dirgha completion bash)\"",
    "  zsh:   dirgha completion zsh > /usr/local/share/zsh/site-functions/_dirgha",
    "  fish:  dirgha completion fish > ~/.config/fish/completions/dirgha.fish",
  ].join("\n");
}

export const completionSubcommand: Subcommand = {
  name: "completion",
  description: "Print a shell completion script (bash, zsh, fish)",
  async run(argv): Promise<number> {
    if (argv.includes("--help") || argv.includes("-h") || argv[0] === "help") {
      stdout.write(`${usage()}\n`);
      return 0;
    }
    const shellName = argv.find((a) => !a.startsWith("-"));
    if (
      !shellName ||
      !(SUPPORTED_SHELLS as readonly string[]).includes(shellName)
    ) {
      stderr.write(
        `dirgha completion: unknown shell "${shellName ?? ""}" (expected: bash | zsh | fish)\n${usage()}\n`,
      );
      return 2;
    }
    stdout.write(completionScript(shellName as ShellName));
    return 0;
  },
};
