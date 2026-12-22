/**
 * /curator — prune empty memory entries and merge duplicates with a
 * dry-run preview by default.
 *
 * Usage:
 *   /curator [preview] [--scope all|store|auto] [--apply]
 *
 * Dry-run is the default: nothing is written until `--apply` is passed.
 */

import { homedir } from "node:os";
import { join } from "node:path";
import { stat } from "node:fs/promises";
import type { SlashCommand } from "./types.js";
import { createMemoryStore } from "../../context/memory.js";
import { curateAutoMemory, curateMemoryStore, type CuratorPlan } from "../../context/curator.js";

function usage(): string {
  return [
    "Usage:",
    "  /curator                         Preview prune/merge (dry run)",
    "  /curator --apply                 Apply the previewed changes",
    "  /curator --scope store|auto|all  Limit which memory surface is curated",
  ].join("\n");
}

type Scope = "all" | "store" | "auto";

interface CuratorArgs {
  apply: boolean;
  scope: Scope;
  help: boolean;
}

function parseCuratorArgs(args: string[]): CuratorArgs {
  const parsed: CuratorArgs = { apply: false, scope: "all", help: false };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--help" || arg === "-h") parsed.help = true;
    else if (arg === "--apply" || arg === "apply") parsed.apply = true;
    else if (arg === "--dry-run" || arg === "preview") parsed.apply = false;
    else if (arg === "--scope" && args[i + 1]) {
      const next = args[++i];
      if (next === "all" || next === "store" || next === "auto") parsed.scope = next;
    } else if (arg.startsWith("--scope=")) {
      const next = arg.slice("--scope=".length);
      if (next === "all" || next === "store" || next === "auto") parsed.scope = next;
    }
  }
  return parsed;
}

function describePlan(label: string, before: number, after: number, plan: CuratorPlan): string[] {
  const lines = [`${label}: ${before} -> ${after} entries`];
  if (plan.removed.length === 0 && plan.merged.length === 0) {
    lines.push("  clean (no changes)");
    return lines;
  }
  for (const removal of plan.removed) {
    lines.push(`  remove ${removal.id} (${removal.reason})`);
  }
  for (const merge of plan.merged) {
    lines.push(`  merge ${merge.sourceIds.join(", ")} into ${merge.targetId}`);
  }
  return lines;
}

export const curatorCommand: SlashCommand = {
  name: "curator",
  description: "Prune/merge memory entries with a dry-run preview",
  async execute(args) {
    const parsed = parseCuratorArgs(args);
    if (parsed.help) return usage();

    const dryRun = !parsed.apply;
    const home = homedir();
    const lines: string[] = [
      dryRun
        ? "Curator preview (dry run — no changes written)"
        : "Curator apply",
      "",
    ];
    let changed = false;
    let blocked = false;
    let droppedAny = false;

    if (parsed.scope === "all" || parsed.scope === "store") {
      const directory = join(home, ".dirgha", "memory");
      const exists = await stat(directory).then((s) => s.isDirectory()).catch(() => false);
      if (!exists) {
        lines.push("long-term memory: 0 entries (no store directory)");
      } else {
        const store = createMemoryStore({ directory, useFtsIndex: false });
        const result = await curateMemoryStore(store, { dryRun });
        changed = changed || result.plan.changed;
        lines.push(
          ...describePlan("long-term memory", result.before, result.after, result.plan),
        );
        if (result.dropped > 0) {
          droppedAny = true;
          lines.push(`  ${result.dropped} entr${result.dropped === 1 ? "y" : "ies"} withheld by content gate (left on disk)`);
        }
      }
    }

    if (parsed.scope === "all" || parsed.scope === "auto") {
      const result = await curateAutoMemory(
        { cwd: process.cwd(), home },
        { dryRun },
      );
      changed = changed || result.plan.changed;
      lines.push(
        ...describePlan("auto memory", result.before, result.after, result.plan),
      );
      if (result.dropped > 0) {
        droppedAny = true;
        lines.push(`  ${result.dropped} entr${result.dropped === 1 ? "y" : "ies"} withheld by content gate (left on disk)`);
      }
      if (result.blocked) {
        blocked = true;
        lines.push("  apply skipped: withheld entries remain on disk");
      }
    }

    if (dryRun && changed) {
      lines.push("", "Run /curator --apply to write these changes.");
    } else if (!dryRun && blocked) {
      lines.push("", "Apply incomplete: withheld entries remain on disk.");
    } else if (!dryRun && changed) {
      lines.push("", "Changes applied.");
    } else if (droppedAny) {
      lines.push("", "Nothing to curate; withheld entries remain on disk.");
    } else {
      lines.push("", "Memory is already clean.");
    }
    return lines.join("\n");
  },
};
