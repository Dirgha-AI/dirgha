/**
 * Project-local knowledge cards (`.dirgha/knowledge/*.md`).
 *
 * A card is curated, reviewable Markdown with frontmatter fields
 * `id`, `scope`, `tags`, `updated`, and `source`. Cards attach to agent
 * context by repo-relative path globs (`scope`). Validation reports
 * every issue instead of silently dropping malformed cards.
 */

import {
  getString,
  getStringList,
  parseFrontmatter,
} from "./frontmatter.js";
import { matchesAnyGlob, normalizeRepoPath } from "./glob.js";
import {
  createNodeProjectFs,
  type ProjectFs,
} from "./project-fs.js";

export const KNOWLEDGE_DIR = ".dirgha/knowledge";

export interface KnowledgeCard {
  id: string;
  scope: string[];
  tags: string[];
  updated: string;
  source: string;
  body: string;
  path: string;
}

export interface KnowledgeIssue {
  path: string;
  message: string;
}

export interface KnowledgeLoadResult {
  cards: KnowledgeCard[];
  issues: KnowledgeIssue[];
}

const SLUG = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const DATE = /^\d{4}-\d{2}-\d{2}(?:[T ][0-9:.+-Z]+)?$/;

export interface ParseCardResult {
  card?: KnowledgeCard;
  issues: string[];
}

export function parseKnowledgeCard(
  path: string,
  text: string,
): ParseCardResult {
  const parsed = parseFrontmatter(text);
  if (!parsed.ok) return { issues: [parsed.error] };
  const issues: string[] = [];
  const data = parsed.data;

  const id = getString(data, "id")?.trim() ?? "";
  if (!id) issues.push("id is required");
  else if (!SLUG.test(id)) {
    issues.push("id must match [A-Za-z0-9][A-Za-z0-9._-]*");
  }

  const scope = getStringList(data, "scope");
  if (scope === undefined) issues.push("scope is required");
  else if (scope.length === 0) issues.push("scope must list at least one path glob");

  const tags = getStringList(data, "tags");
  if (tags === undefined) issues.push("tags is required");

  const updated = getString(data, "updated")?.trim() ?? "";
  if (!updated) issues.push("updated is required");
  else if (!DATE.test(updated) || Number.isNaN(Date.parse(updated))) {
    issues.push("updated must be an ISO date (YYYY-MM-DD)");
  }

  const source = getString(data, "source")?.trim() ?? "";
  if (!source) issues.push("source is required");

  const body = parsed.body.trim();
  if (!body) issues.push("body is required");

  if (issues.length > 0) return { issues };
  return {
    card: {
      id,
      scope: scope ?? [],
      tags: tags ?? [],
      updated,
      source,
      body,
      path,
    },
    issues: [],
  };
}

export interface LoadKnowledgeOptions {
  cwd?: string;
  fs?: ProjectFs;
  directory?: string;
}

export async function loadKnowledgeCards(
  options: LoadKnowledgeOptions = {},
): Promise<KnowledgeLoadResult> {
  const cwd = options.cwd ?? process.cwd();
  const fs = options.fs ?? createNodeProjectFs(cwd);
  const dir = options.directory ?? KNOWLEDGE_DIR;
  const files = (await fs.listFiles(dir))
    .filter((path) => path.endsWith(".md"))
    .sort();
  const cards: KnowledgeCard[] = [];
  const issues: KnowledgeIssue[] = [];
  const seen = new Map<string, string>();

  for (const path of files) {
    const text = await fs.readText(path);
    if (text === null) {
      issues.push({ path, message: "file could not be read" });
      continue;
    }
    const result = parseKnowledgeCard(path, text);
    for (const message of result.issues) issues.push({ path, message });
    if (!result.card) continue;
    const prior = seen.get(result.card.id);
    if (prior) {
      issues.push({
        path,
        message: `duplicate id "${result.card.id}" (already defined in ${prior})`,
      });
      continue;
    }
    seen.set(result.card.id, path);
    cards.push(result.card);
  }
  cards.sort((a, b) => a.id.localeCompare(b.id));
  issues.sort((a, b) => a.path.localeCompare(b.path) || a.message.localeCompare(b.message));
  return { cards, issues };
}

export function searchKnowledgeCards(
  cards: readonly KnowledgeCard[],
  query: string,
): KnowledgeCard[] {
  const tokens = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return [];
  return cards
    .filter((card) => {
      const haystack = [
        card.id,
        card.tags.join(" "),
        card.source,
        card.body,
      ]
        .join(" ")
        .toLowerCase();
      return tokens.every((token) => haystack.includes(token));
    })
    .sort((a, b) => a.id.localeCompare(b.id));
}

/** Cards whose scope globs match the given repo-relative file path. */
export function cardsForPath(
  cards: readonly KnowledgeCard[],
  filePath: string,
): KnowledgeCard[] {
  const normalized = normalizeRepoPath(filePath);
  if (!normalized) return [];
  return cards
    .filter((card) => matchesAnyGlob(normalized, card.scope))
    .sort((a, b) => a.id.localeCompare(b.id));
}

/** Render matched cards as a bounded context block; empty when no cards. */
export function renderKnowledgeContext(cards: readonly KnowledgeCard[]): string {
  if (cards.length === 0) return "";
  const parts = cards.map((card) => {
    const meta = [
      `source: ${card.source}`,
      `scope: ${card.scope.join(", ")}`,
      `tags: ${card.tags.length > 0 ? card.tags.join(", ") : "none"}`,
      `updated: ${card.updated}`,
    ].join("\n");
    return `### ${card.id}\n${meta}\n\n${card.body}`;
  });
  return `<knowledge_cards>\n${parts.join("\n\n---\n\n")}\n</knowledge_cards>\n`;
}
