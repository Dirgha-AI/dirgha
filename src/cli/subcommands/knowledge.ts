/**
 * `dirgha knowledge <validate|list|search|show|attach>` — manage
 * project-local knowledge cards in `.dirgha/knowledge/*.md`.
 */

import { stdout, stderr } from "node:process";
import { style, defaultTheme } from "../../tui/theme.js";
import { emitJson, fail, isJsonFlag, ok } from "../json.js";
import {
  cardsForPath,
  KNOWLEDGE_DIR,
  loadKnowledgeCards,
  renderKnowledgeContext,
  searchKnowledgeCards,
} from "../../project/knowledge-cards.js";
import type { Subcommand } from "./index.js";

const HELP = [
  "usage: dirgha knowledge <validate|list|search|show|attach> [args] [--json]",
  "",
  "  validate                 Validate every card in .dirgha/knowledge/",
  "  list                     List cards (id, tags, scope)",
  "  search <query>           Search id/tags/source/body",
  "  show <id>                Print one card",
  "  attach <path>            Print cards whose scope matches <path>",
  "",
  "Frontmatter: id, scope (path globs), tags, updated, source.",
].join("\n");

export const knowledgeSubcommand: Subcommand = {
  name: "knowledge",
  description: "Validate, list, search, and attach project knowledge cards",
  async run(argv, ctx): Promise<number> {
    const op = argv[0] ?? "help";
    if (op === "help" || op === "-h" || op === "--help") {
      stdout.write(`${HELP}\n`);
      return 0;
    }
    const json = isJsonFlag(argv);
    const args = argv.slice(1).filter((a) => a !== "--json");
    try {
      const loaded = await loadKnowledgeCards({ cwd: ctx.cwd });

      if (op === "validate") {
        if (json) {
          // One stable envelope; `valid: false` with exit 1 is the verdict.
          emitJson(
            ok({
              valid: loaded.issues.length === 0,
              cards: loaded.cards.length,
              issues: loaded.issues,
            }),
          );
          return loaded.issues.length === 0 ? 0 : 1;
        }
        if (loaded.issues.length === 0) {
          stdout.write(style(defaultTheme.success, `✓ ${loaded.cards.length} knowledge card(s) valid\n`));
          return 0;
        }
        for (const issue of loaded.issues) {
          stderr.write(`${issue.path}: ${issue.message}\n`);
        }
        return 1;
      }

      if (op === "list") {
        if (json) {
          emitJson(ok({ cards: loaded.cards, issues: loaded.issues }));
        } else if (loaded.cards.length === 0) {
          stdout.write(style(defaultTheme.muted, `(no knowledge cards in ${KNOWLEDGE_DIR})\n`));
        } else {
          for (const card of loaded.cards) {
            const tags = card.tags.length > 0 ? card.tags.join(",") : "no-tags";
            stdout.write(`  ${card.id.padEnd(28)}  ${style(defaultTheme.muted, tags.padEnd(18))}  ${card.scope.join(", ")}\n`);
          }
        }
        return loaded.issues.length === 0 ? 0 : 1;
      }

      if (op === "search") {
        const query = args.join(" ").trim();
        if (!query) {
          if (json) emitJson(fail("INVALID_ARGUMENT", "missing search query"));
          else stderr.write(`Missing search query.\n${HELP}\n`);
          return 2;
        }
        const hits = searchKnowledgeCards(loaded.cards, query);
        if (json) emitJson(ok({ query, hits }));
        else if (hits.length === 0) stdout.write(`No knowledge cards match "${query}".\n`);
        else for (const card of hits) stdout.write(`  ${card.id} — ${card.source}\n`);
        return 0;
      }

      if (op === "show") {
        const id = args[0];
        if (!id) {
          if (json) emitJson(fail("INVALID_ARGUMENT", "missing card id"));
          else stderr.write(`Missing card id.\n${HELP}\n`);
          return 2;
        }
        const card = loaded.cards.find((c) => c.id === id);
        if (!card) {
          if (json) emitJson(fail("NOT_FOUND", `knowledge card "${id}" not found`));
          else stderr.write(`Knowledge card "${id}" not found.\n`);
          return 1;
        }
        if (json) {
          emitJson(ok({ card }));
        } else {
          stdout.write(`# ${card.id}\n`);
          stdout.write(`source:  ${card.source}\n`);
          stdout.write(`updated: ${card.updated}\n`);
          stdout.write(`scope:   ${card.scope.join(", ")}\n`);
          stdout.write(`tags:    ${card.tags.join(", ") || "none"}\n\n`);
          stdout.write(`${card.body}\n`);
        }
        return 0;
      }

      if (op === "attach") {
        const target = args[0];
        if (!target) {
          if (json) emitJson(fail("INVALID_ARGUMENT", "missing target path"));
          else stderr.write(`Missing target path.\n${HELP}\n`);
          return 2;
        }
        const matched = cardsForPath(loaded.cards, target);
        if (json) {
          emitJson(ok({ path: target, cards: matched, context: renderKnowledgeContext(matched) }));
        } else {
          const context = renderKnowledgeContext(matched);
          stdout.write(context || `(no knowledge cards apply to ${target})\n`);
        }
        return 0;
      }

      const message = `unknown knowledge subcommand "${op}"`;
      if (json) emitJson(fail("INVALID_ARGUMENT", message));
      else stderr.write(`${message}\n${HELP}\n`);
      return 2;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (json) emitJson(fail("INTERNAL", message));
      else stderr.write(`knowledge failed: ${message}\n`);
      return 1;
    }
  },
};
