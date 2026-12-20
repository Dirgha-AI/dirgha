/**
 * `dirgha rules <validate|list|show|resolve>` — inspect project-local
 * scoped rules in `.dirgha/rules/*.md` and resolve rules for a file path.
 */

import { stdout, stderr } from "node:process";
import { style, defaultTheme } from "../../tui/theme.js";
import { emitJson, fail, isJsonFlag, ok } from "../json.js";
import {
  loadRules,
  RULES_DIR,
  renderRulesContext,
  resolveRules,
  rulesMatchingPath,
} from "../../project/rules.js";
import type { Subcommand } from "./index.js";

const HELP = [
  "usage: dirgha rules <validate|list|show|resolve> [args] [--json]",
  "",
  "  validate                 Validate every rule in .dirgha/rules/",
  "  list                     List rules (id, activation, globs)",
  "  show <id>                Print one rule",
  "  resolve <path>           Rules applicable to <path>",
  "    --include-manual       Include matching activation=manual rules",
  "    --include-model-decided  Include matching activation=model-decided rules",
  "    --manual <id>          Include one specific manual rule (repeatable)",
  "    --model-decided <id>   Include one specific model-decided rule (repeatable)",
  "",
  "Frontmatter: id, description, globs, activation (always|manual|model-decided).",
].join("\n");

interface ResolveArgs {
  path?: string;
  includeManual: boolean;
  includeModelDecided: boolean;
  manualIds: string[];
  modelDecidedIds: string[];
}

function parseResolveArgs(args: readonly string[]): ResolveArgs {
  const out: ResolveArgs = {
    includeManual: false,
    includeModelDecided: false,
    manualIds: [],
    modelDecidedIds: [],
  };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--include-manual") out.includeManual = true;
    else if (arg === "--include-model-decided") out.includeModelDecided = true;
    else if (arg === "--manual" && args[i + 1]) out.manualIds.push(args[++i]);
    else if (arg === "--model-decided" && args[i + 1]) {
      out.modelDecidedIds.push(args[++i]);
    } else if (!arg.startsWith("--") && !out.path) out.path = arg;
  }
  return out;
}

export const rulesSubcommand: Subcommand = {
  name: "rules",
  description: "Validate and resolve scoped rules in .dirgha/rules",
  async run(argv, ctx): Promise<number> {
    const op = argv[0] ?? "help";
    if (op === "help" || op === "-h" || op === "--help") {
      stdout.write(`${HELP}\n`);
      return 0;
    }
    const json = isJsonFlag(argv);
    const args = argv.slice(1).filter((a) => a !== "--json");
    try {
      const loaded = await loadRules({ cwd: ctx.cwd });

      if (op === "validate") {
        if (json) {
          emitJson(
            ok({
              valid: loaded.issues.length === 0,
              rules: loaded.rules.length,
              issues: loaded.issues,
            }),
          );
          return loaded.issues.length === 0 ? 0 : 1;
        }
        if (loaded.issues.length === 0) {
          stdout.write(style(defaultTheme.success, `✓ ${loaded.rules.length} rule(s) valid\n`));
          return 0;
        }
        for (const issue of loaded.issues) {
          stderr.write(`${issue.path}: ${issue.message}\n`);
        }
        return 1;
      }

      if (op === "list") {
        if (json) {
          emitJson(ok({ rules: loaded.rules, issues: loaded.issues }));
        } else if (loaded.rules.length === 0) {
          stdout.write(style(defaultTheme.muted, `(no rules in ${RULES_DIR})\n`));
        } else {
          for (const rule of loaded.rules) {
            stdout.write(`  ${rule.id.padEnd(28)}  ${style(defaultTheme.muted, rule.activation.padEnd(14))}  ${rule.globs.join(", ")}\n`);
          }
        }
        return loaded.issues.length === 0 ? 0 : 1;
      }

      if (op === "show") {
        const id = args[0];
        if (!id) {
          if (json) emitJson(fail("INVALID_ARGUMENT", "missing rule id"));
          else stderr.write(`Missing rule id.\n${HELP}\n`);
          return 2;
        }
        const rule = loaded.rules.find((r) => r.id === id);
        if (!rule) {
          if (json) emitJson(fail("NOT_FOUND", `rule "${id}" not found`));
          else stderr.write(`Rule "${id}" not found.\n`);
          return 1;
        }
        if (json) {
          emitJson(ok({ rule }));
        } else {
          stdout.write(`# ${rule.id}\n`);
          stdout.write(`description: ${rule.description}\n`);
          stdout.write(`activation:  ${rule.activation}\n`);
          stdout.write(`globs:       ${rule.globs.join(", ")}\n\n`);
          stdout.write(`${rule.body}\n`);
        }
        return 0;
      }

      if (op === "resolve") {
        const parsed = parseResolveArgs(args);
        if (!parsed.path) {
          if (json) emitJson(fail("INVALID_ARGUMENT", "missing target path"));
          else stderr.write(`Missing target path.\n${HELP}\n`);
          return 2;
        }
        const matching = rulesMatchingPath(loaded.rules, parsed.path);
        const applicable = resolveRules(loaded.rules, parsed.path, {
          includeManual: parsed.includeManual,
          includeModelDecided: parsed.includeModelDecided,
          manualIds: parsed.manualIds,
          modelDecidedIds: parsed.modelDecidedIds,
        });
        if (json) {
          emitJson(
            ok({
              path: parsed.path,
              matching: matching.map((r) => r.id),
              rules: applicable,
              context: renderRulesContext(applicable),
            }),
          );
        } else if (applicable.length === 0) {
          stdout.write(`(no rules apply to ${parsed.path})\n`);
        } else {
          stdout.write(renderRulesContext(applicable));
        }
        return 0;
      }

      const message = `unknown rules subcommand "${op}"`;
      if (json) emitJson(fail("INVALID_ARGUMENT", message));
      else stderr.write(`${message}\n${HELP}\n`);
      return 2;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (json) emitJson(fail("INTERNAL", message));
      else stderr.write(`rules failed: ${message}\n`);
      return 1;
    }
  },
};
