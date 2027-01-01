/**
 * `dirgha codemap` — deterministic repository map (W1-05 first slice).
 *
 *   dirgha codemap [--json] [--out <file>] [--dry-run] [--include-tests]
 *
 * Builds `dirgha.repomap.v1` from the files in the current directory:
 * modules, resolved dependency edges, entry points, a module → test map,
 * cycles, unresolved relative-import misses and skipped secret-shaped paths.
 * `--dry-run` reports what would be written without creating the file.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { stdout, stderr } from "node:process";
import { resolve } from "node:path";
import type { Subcommand, SubcommandCtx } from "./index.js";
import { parseFlags } from "../flags.js";
import { emitJson, fail, ok } from "../json.js";
import { buildRepoMap, serializeRepoMap, writeRepoMap } from "../../repos/codemaps.js";

const HELP = `Usage: dirgha codemap [--json] [--out <file>] [--dry-run] [--include-tests]

Build a deterministic repository map (dirgha.repomap.v1): modules, resolved
dependency edges, entry points, module -> test map, cycles, unresolved
relative imports (reported as misses) and skipped secret-shaped paths.

  --json            Print the full map as JSON
  --out <file>      Write the map to <file>
  --dry-run         Report the plan without writing the file
  --include-tests   Include test modules in the map (default: tests only in testMap)
`;

export const codemapSubcommand: Subcommand = {
  name: "codemap",
  aliases: ["repomap"],
  description: "Deterministic repository map (modules, edges, entry points, tests, cycles)",
  async run(argv: string[], ctx: SubcommandCtx): Promise<number> {
    const { flags } = parseFlags(argv);
    if (flags.help === true || flags.h === true || argv[0] === "help") {
      stdout.write(HELP);
      return 0;
    }
    const asJson = flags.json === true;
    const outFlag = typeof flags.out === "string" ? flags.out : undefined;
    const dryRun = flags["dry-run"] === true;
    try {
      const map = buildRepoMap({
        root: ctx.cwd,
        includeTests: flags["include-tests"] === true,
      });
      if (dryRun) {
        const payload = {
          dryRun: true,
          out: outFlag ? resolve(ctx.cwd, outFlag) : null,
          bytes: Buffer.byteLength(serializeRepoMap(map), "utf8"),
          summary: map.summary,
          provenance: map.provenance,
        };
        if (asJson) emitJson(ok(payload));
        else {
          stdout.write(
            `Dry run: ${payload.bytes} bytes, ${map.summary.modules} modules, ${map.summary.edges} edges` +
              (outFlag ? ` -> ${payload.out}` : "") +
              "\n",
          );
        }
        return 0;
      }
      if (outFlag) {
        const outPath = resolve(ctx.cwd, outFlag);
        const bytes = writeRepoMap(map, outPath);
        if (asJson) emitJson(ok({ out: outPath, bytes, summary: map.summary, provenance: map.provenance }));
        else stdout.write(`Wrote ${outPath} (${bytes} bytes, ${map.summary.modules} modules)\n`);
        return 0;
      }
      if (asJson) {
        stdout.write(serializeRepoMap(map));
        return 0;
      }
      stdout.write(`Repository map (${map.provenance.commit.slice(0, 12)})\n`);
      stdout.write(`  modules:      ${map.summary.modules}\n`);
      stdout.write(`  edges:        ${map.summary.edges}\n`);
      stdout.write(`  entry points: ${map.entryPoints.join(", ") || "(none)"}\n`);
      stdout.write(`  tests:        ${map.summary.tests}\n`);
      stdout.write(`  cycles:       ${map.cycles.length}\n`);
      stdout.write(`  misses:       ${map.summary.misses}\n`);
      stdout.write(`  skipped:      ${map.summary.skipped}\n`);
      return 0;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (asJson) emitJson(fail("INVALID_ARGUMENT", message));
      else stderr.write(`codemap failed: ${message}\n`);
      return 1;
    }
  },
};
