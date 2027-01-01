/**
 * `dirgha sessions ...` — session lineage tree, jump, export matrix and
 * share bundles.
 *
 *   sessions tree [--json]
 *   sessions jump <#n|id|prefix> [--json]
 *   sessions delete <#n|id|prefix> [--subtree] [--json]
 *   sessions export [id] [--selection single|subtree|all] [--out <dir>]
 *                    [--stdout] [--format html|jsonl|json]
 *   sessions share [id] [--selection single|subtree|all] [--out <file>]
 *   sessions verify <bundle-dir|share-file>
 *
 * The JSONL store is the source of truth; lineage comes from `branch`
 * entries written by fork/branch. Exports are local files only: upload is
 * owner-gated infrastructure and is not performed by this command.
 */

import { readFile, unlink } from "node:fs/promises";
import { join, resolve } from "node:path";
import { stdout, stderr } from "node:process";
import { createSessionStore, parseSessionEntries, type SessionEntry } from "../../context/session.js";
import {
  formatAge,
  formatTokenTotal,
  loadSessionForest,
  renderSessionTree,
  resolveSessionRef,
  sessionForestJson,
  sessionStatus,
  type SessionTreeNode,
} from "../../context/session-tree.js";
import {
  readShareBundle,
  renderSessionHtml,
  verifySessionBundle,
  writeSessionBundle,
  writeShareBundle,
  type SessionSelectionKind,
} from "../../context/session-export.js";
import { closeSession } from "../../state/index.js";
import { style, defaultTheme } from "../../tui/theme.js";
import { searchSessionTranscripts } from "../../context/session-search.js";
import type { Subcommand } from "./index.js";

const USAGE = [
  "usage: dirgha sessions <tree|jump|search|delete|export|share|verify> ...",
  "  sessions tree [--json]                     Session lineage tree",
  "  sessions search <query> [--json] [--limit n]  Transcript search across saved sessions",
  "  sessions jump <#n|id|prefix> [--json]       Inspect a tree entry",
  "  sessions delete <#n|id|prefix> [--subtree]  Delete a session (and, with",
  "                  [--json]                     --subtree, its child sessions)",
  "  sessions export [id] [--selection single|subtree|all] [--out <dir>]",
  "                  [--stdout --format html|jsonl|json]",
  "                                             JSONL + HTML + manifest bundle",
  "  sessions share [id] [--selection single|subtree|all] [--out <file>]",
  "                                             One shareable bundle file",
  "  sessions verify <bundle-dir|share-file>     Verify manifest hashes",
].join("\n");

interface ParsedArgs {
  positionals: string[];
  flags: Record<string, string | true>;
}

function parseArgs(argv: readonly string[], valueFlags: readonly string[]): ParsedArgs {
  const positionals: string[] = [];
  const flags: Record<string, string | true> = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (!arg.startsWith("--")) {
      positionals.push(arg);
      continue;
    }
    const eq = arg.indexOf("=");
    const name = eq === -1 ? arg.slice(2) : arg.slice(2, eq);
    if (eq !== -1) {
      flags[name] = arg.slice(eq + 1);
    } else if (valueFlags.includes(name)) {
      const next = argv[i + 1];
      if (next !== undefined) {
        flags[name] = next;
        i += 1;
      }
    } else {
      flags[name] = true;
    }
  }
  return { positionals, flags };
}

function isHelp(argv: readonly string[]): boolean {
  return argv.includes("--help") || argv.includes("-h") || argv[0] === "help";
}

function selectionKind(value: string | true | undefined): SessionSelectionKind | undefined {
  if (value === "single" || value === "subtree" || value === "all") return value;
  return undefined;
}

function nodeJson(node: SessionTreeNode, index: number, now: Date): Record<string, unknown> {
  return {
    index,
    id: node.id,
    title: node.title,
    parentId: node.parentId,
    branchName: node.branchName,
    depth: node.depth,
    status: sessionStatus(node, now),
    age: formatAge(node.updatedAt, now),
    createdAt: node.createdAt,
    updatedAt: node.updatedAt,
    messageCount: node.messageCount,
    entryCount: node.entryCount,
    tokens: node.usage.inputTokens + node.usage.outputTokens,
    costUsd: node.usage.costUsd,
    orphan: node.orphan,
    cycle: node.cycle,
  };
}

export const sessionsSubcommand: Subcommand = {
  name: "sessions",
  description: "Session lineage tree, jump, export (JSONL/HTML) and share bundles",
  async run(argv, ctx): Promise<number> {
    if (isHelp(argv)) {
      stdout.write(`${USAGE}\n`);
      return 0;
    }

    const [op = "tree", ...rest] = argv;
    const now = new Date();
    const store = createSessionStore();

    if (op === "tree" || op === "list") {
      const { flags } = parseArgs(rest, []);
      const forest = await loadSessionForest(store);
      if (flags.json === true) {
        stdout.write(`${JSON.stringify(sessionForestJson(forest, now), null, 2)}\n`);
        return 0;
      }
      const roots = forest.roots.length;
      stdout.write(
        `\n${style(defaultTheme.accent, `Sessions (${forest.nodes.length})`)}  ${roots} root${roots === 1 ? "" : "s"}\n\n`,
      );
      stdout.write(`${renderSessionTree(forest, { now })}\n\n`);
      stdout.write(
        style(defaultTheme.muted, "  jump in the REPL with /session jump <#n|id>\n"),
      );
      return 0;
    }

    if (op === "search") {
      const { positionals, flags } = parseArgs(rest, ["limit"]);
      const query = positionals.join(" ").trim();
      if (!query) {
        stderr.write(`a search query is required\n${USAGE}\n`);
        return 1;
      }
      const limitArg = typeof flags.limit === "string" ? Number(flags.limit) : undefined;
      if (flags.limit !== undefined && (limitArg === undefined || !Number.isFinite(limitArg))) {
        stderr.write(`invalid --limit: ${String(flags.limit)}\n`);
        return 1;
      }
      const hits = await searchSessionTranscripts(query, { directory: store.directory, limit: limitArg });
      if (flags.json === true) {
        stdout.write(`${JSON.stringify({ query, results: hits }, null, 2)}\n`);
        return 0;
      }
      if (hits.length === 0) {
        stdout.write(`No sessions match "${query}".\n`);
        return 0;
      }
      stdout.write(`\n${style(defaultTheme.accent, `${hits.length} session(s) match "${query}"`)}\n\n`);
      for (const hit of hits) {
        const name = hit.title?.trim() ? hit.title.trim() : "(unnamed)";
        stdout.write(`  ${name}  [${hit.id}]  ${hit.messageCount} msg  score ${hit.score}\n`);
        stdout.write(`    ${hit.snippet}\n`);
        stdout.write(`    continue: dirgha resume ${hit.id}\n\n`);
      }
      return 0;
    }

    if (op === "jump") {
      const { positionals, flags } = parseArgs(rest, []);
      const ref = positionals[0];
      if (!ref) {
        stderr.write(`${USAGE}\n`);
        return 1;
      }
      const forest = await loadSessionForest(store);
      const resolved = resolveSessionRef(forest, ref);
      if (!resolved.ok) {
        stderr.write(
          resolved.reason === "ambiguous"
            ? `Ambiguous session ref "${ref}": ${resolved.matches.join(", ")}\n`
            : `No session matches "${ref}".\n`,
        );
        return 1;
      }
      const node = resolved.node;
      if (flags.json === true) {
        stdout.write(`${JSON.stringify(nodeJson(node, resolved.index, now), null, 2)}\n`);
        return 0;
      }
      stdout.write(
        `\n${style(defaultTheme.accent, `Session #${resolved.index} ${node.id}`)}\n`,
      );
      if (node.title) stdout.write(`  title    ${node.title}\n`);
      if (node.parentId) stdout.write(`  parent   ${node.parentId}${node.orphan ? " (missing)" : ""}\n`);
      stdout.write(
        `  status   ${sessionStatus(node, now)} · ${node.messageCount} msg · ${formatTokenTotal(node.usage.inputTokens + node.usage.outputTokens)} tok · ${formatAge(node.updatedAt, now)} ago\n`,
      );
      stdout.write(`  path     ${join(store.directory, `${node.id}.jsonl`)}\n`);
      stdout.write(`  continue dirgha resume ${node.id} "<prompt>"\n`);
      stdout.write(`  in REPL  /session jump ${resolved.index}\n\n`);
      return 0;
    }

    if (op === "delete") {
      const { positionals, flags } = parseArgs(rest, []);
      const ref = positionals[0];
      if (!ref) {
        stderr.write(`${USAGE}\n`);
        return 1;
      }
      const forest = await loadSessionForest(store);
      const resolved = resolveSessionRef(forest, ref);
      if (!resolved.ok) {
        stderr.write(
          resolved.reason === "ambiguous"
            ? `Ambiguous session ref "${ref}": ${resolved.matches.join(", ")}\n`
            : `No session matches "${ref}".\n`,
        );
        return 1;
      }
      const node = resolved.node;
      const descendants: string[] = [];
      const collect = (id: string): void => {
        for (const child of forest.nodes.filter((n) => n.parentId === id)) {
          descendants.push(child.id);
          collect(child.id);
        }
      };
      collect(node.id);
      if (descendants.length > 0 && flags.subtree !== true) {
        stderr.write(
          `Session ${node.id} has ${descendants.length} child session(s); pass --subtree to delete them too.\n`,
        );
        return 1;
      }
      const ids = flags.subtree === true ? [node.id, ...descendants] : [node.id];
      const deleted: string[] = [];
      for (const id of ids) {
        try {
          await unlink(join(store.directory, `${id}.jsonl`));
        } catch {
          /* already gone on disk; still drop the state-index entry */
        }
        await closeSession(id);
        deleted.push(id);
      }
      if (flags.json === true) {
        stdout.write(`${JSON.stringify({ deleted, count: deleted.length }, null, 2)}\n`);
        return 0;
      }
      stdout.write(
        `${style(defaultTheme.success, "✓")} deleted ${deleted.length} session(s): ${deleted.join(", ")}\n`,
      );
      return 0;
    }

    if (op === "export") {
      const { positionals, flags } = parseArgs(rest, ["out", "selection", "format"]);
      const kind = selectionKind(flags.selection) ?? "single";
      if (flags.selection !== undefined && selectionKind(flags.selection) === undefined) {
        stderr.write(`invalid --selection: ${String(flags.selection)}\n`);
        return 1;
      }
      const ref = positionals[0];
      const forest = await loadSessionForest(store);
      let rootId: string | undefined;
      if (kind !== "all") {
        if (!ref) {
          stderr.write(`a session id is required for --selection ${kind}\n`);
          return 1;
        }
        const resolved = resolveSessionRef(forest, ref);
        if (!resolved.ok) {
          stderr.write(
            resolved.reason === "ambiguous"
              ? `Ambiguous session ref "${ref}": ${resolved.matches.join(", ")}\n`
              : `No session matches "${ref}".\n`,
          );
          return 1;
        }
        rootId = resolved.node.id;
      }

      if (flags.stdout === true) {
        if (kind !== "single" || !rootId) {
          stderr.write("--stdout supports --selection single only\n");
          return 1;
        }
        const format = typeof flags.format === "string" ? flags.format : "html";
        const path = join(store.directory, `${rootId}.jsonl`);
        const raw = await readFile(path, "utf8");
        const entries: SessionEntry[] = parseSessionEntries(raw);
        const node = forest.byId.get(rootId)!;
        if (format === "jsonl") {
          stdout.write(raw);
        } else if (format === "html") {
          stdout.write(
            renderSessionHtml({
              id: rootId,
              title: node.title,
              parentId: node.parentId,
              entries,
              exportedAt: now.toISOString(),
            }),
          );
        } else if (format === "json") {
          const messages = entries
            .filter((entry): entry is Extract<SessionEntry, { type: "message" }> => entry.type === "message")
            .map((entry) => entry.message);
          stdout.write(
            `${JSON.stringify({ id: rootId, exportedAt: now.toISOString(), entries, messages }, null, 2)}\n`,
          );
        } else {
          stderr.write(`invalid --format: ${format} (html|jsonl|json)\n`);
          return 1;
        }
        return 0;
      }

      const outDir = resolve(
        ctx.cwd,
        typeof flags.out === "string"
          ? flags.out
          : `dirgha-export-${kind === "all" ? "all" : rootId!.slice(0, 8)}`,
      );
      const written = await writeSessionBundle({
        store,
        selection: { kind, rootId },
        outDir,
        now,
      });
      stdout.write(
        `${style(defaultTheme.success, "✓")} wrote ${written.manifest.sessions.length} session(s) to ${written.dir}\n`,
      );
      stdout.write(`  ${written.files.length} transcript file(s) + manifest.json\n`);
      stdout.write(`  verify: dirgha sessions verify ${written.dir}\n`);
      return 0;
    }

    if (op === "share") {
      const { positionals, flags } = parseArgs(rest, ["out", "selection"]);
      const kind = selectionKind(flags.selection) ?? "single";
      if (flags.selection !== undefined && selectionKind(flags.selection) === undefined) {
        stderr.write(`invalid --selection: ${String(flags.selection)}\n`);
        return 1;
      }
      const ref = positionals[0];
      const forest = await loadSessionForest(store);
      let rootId: string | undefined;
      if (kind !== "all") {
        if (!ref) {
          stderr.write(`a session id is required for --selection ${kind}\n`);
          return 1;
        }
        const resolved = resolveSessionRef(forest, ref);
        if (!resolved.ok) {
          stderr.write(
            resolved.reason === "ambiguous"
              ? `Ambiguous session ref "${ref}": ${resolved.matches.join(", ")}\n`
              : `No session matches "${ref}".\n`,
          );
          return 1;
        }
        rootId = resolved.node.id;
      }
      const outFile = resolve(
        ctx.cwd,
        typeof flags.out === "string"
          ? flags.out
          : `dirgha-share-${kind === "all" ? "all" : rootId!.slice(0, 8)}.json`,
      );
      const written = await writeShareBundle({
        store,
        selection: { kind, rootId },
        outFile,
        now,
      });
      stdout.write(
        `${style(defaultTheme.success, "✓")} wrote share bundle ${written.file} (${written.manifest.sessions.length} session(s), ${written.files.length} embedded file(s), ${written.bytes} bytes)\n`,
      );
      stdout.write(`  verify: dirgha sessions verify ${written.file}\n`);
      stdout.write(
        "  upload/distribution is owner-gated infrastructure; this command only writes the local bundle.\n",
      );
      return 0;
    }

    if (op === "verify") {
      const { positionals } = parseArgs(rest, []);
      const target = positionals[0];
      if (!target) {
        stderr.write(`${USAGE}\n`);
        return 1;
      }
      const path = resolve(ctx.cwd, target);
      const result = path.endsWith(".json")
        ? await readShareBundle(path)
        : await verifySessionBundle(path);
      if (!result.ok) {
        stderr.write(`✗ verification failed for ${path}\n`);
        for (const error of result.errors) stderr.write(`  ${error}\n`);
        return 1;
      }
      stdout.write(
        `${style(defaultTheme.success, "✓")} manifest verified: ${result.manifest?.sessions.length ?? 0} session(s) in ${path}\n`,
      );
      return 0;
    }

    stderr.write(`unknown sessions op "${op}"\n${USAGE}\n`);
    return 1;
  },
};
