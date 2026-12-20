/**
 * `dirgha wiki build [--json]` — generate the deterministic repo wiki at
 * `<cwd>/.dirgha/wiki/` (index.md + wiki.json). Static parse only; no
 * model calls. Rebuilds reuse unchanged files by content hash.
 */

import { stdout, stderr } from "node:process";
import { style, defaultTheme } from "../../tui/theme.js";
import { emitJson, fail, isJsonFlag, ok } from "../json.js";
import { buildRepoWiki, createNodeWikiFs } from "../../project/wiki-build.js";
import { WIKI_DIR } from "../../project/wiki-model.js";
import type { Subcommand } from "./index.js";

const HELP = [
  "usage: dirgha wiki build [--json] [--force]",
  "",
  "  build       Scan the current repo and write .dirgha/wiki/ (index.md + wiki.json)",
  "  --json      Emit the stable JSON envelope with model + rebuild stats",
  "  --force     Re-parse every source file instead of reusing unchanged hashes",
  "",
  "Static analysis only: module map, entry points, import edges, tech stack.",
].join("\n");

export const wikiSubcommand: Subcommand = {
  name: "wiki",
  description: "Build the deterministic repo wiki (.dirgha/wiki)",
  async run(argv, ctx): Promise<number> {
    const op = argv[0] ?? "help";
    if (op === "help" || op === "-h" || op === "--help") {
      stdout.write(`${HELP}\n`);
      return 0;
    }
    const json = isJsonFlag(argv);
    if (op !== "build") {
      const message = `unknown wiki subcommand "${op}"`;
      if (json) emitJson(fail("INVALID_ARGUMENT", message, "dirgha wiki build"));
      else stderr.write(`${message}\n${HELP}\n`);
      return 2;
    }
    try {
      const force = argv.includes("--force");
      const result = await buildRepoWiki({
        fs: createNodeWikiFs(ctx.cwd),
        force,
      });
      if (json) {
        emitJson(
          ok({
            directory: WIKI_DIR,
            written: result.written,
            stats: result.stats,
            model: result.model,
          }),
        );
        return 0;
      }
      const s = result.stats;
      stdout.write(style(defaultTheme.success, `✓ repo wiki built at ${WIKI_DIR}\n`));
      stdout.write(`  files: ${s.total} (parsed ${s.parsed}, reused ${s.reused}, removed ${s.removed})\n`);
      stdout.write(`  modules: ${result.model.modules.length}\n`);
      stdout.write(`  entry points: ${result.model.architecture.entryPoints.join(", ") || "unknown"}\n`);
      stdout.write(`  languages: ${result.model.techStack.languages.join(", ")}\n`);
      stdout.write(`  index: ${result.written.markdown}\n`);
      return 0;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (json) emitJson(fail("INTERNAL", message));
      else stderr.write(`wiki build failed: ${message}\n`);
      return 1;
    }
  },
};
