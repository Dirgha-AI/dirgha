#!/usr/bin/env node
/**
 * Generate the desktop app-server TypeScript contract from its JSON Schema.
 *
 * Usage:
 *   node desktop/scripts/generate-protocol.mjs          # regenerate
 *   node desktop/scripts/generate-protocol.mjs --check  # fail on byte drift
 *
 * The schema is the canonical, editable contract. The checked-in TypeScript is
 * generated output; contract-inventory.test.ts remains the independent guard
 * for declared methods and desktop call sites.
 */

import { readFile, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { compileFromFile } from "json-schema-to-typescript";

const here = dirname(fileURLToPath(import.meta.url));
const schemaPath = resolve(here, "../../protocol/app-server.schema.json");
const outputPath = resolve(here, "../src/generated/app-server.ts");
const bannerComment =
  "/* AUTO-GENERATED from protocol/app-server.schema.json. DO NOT EDIT. */";

async function main() {
  const args = process.argv.slice(2);
  if (args.length > 1 || (args.length === 1 && args[0] !== "--check")) {
    throw new Error("usage: generate-protocol.mjs [--check]");
  }
  const checkOnly = args[0] === "--check";
  const generated = await compileFromFile(schemaPath, {
    bannerComment,
    cwd: dirname(schemaPath),
    // Default true adds `[k: string]: unknown` to every object, which
    // collapses keyof MethodParams/Notifications to string and breaks the
    // discriminated unions in rpc/contracts.ts. Keep it off.
    additionalProperties: false,
  });

  if (checkOnly) {
    const current = await readFile(outputPath, "utf8").catch(() => "");
    if (current !== generated) {
      process.stderr.write(
        "Generated protocol types are stale. Run `npm run protocol:generate`.\n",
      );
      process.exitCode = 1;
      return;
    }
    console.log("protocol:check passed — generated TypeScript matches the schema.");
    return;
  }

  await writeFile(outputPath, generated, "utf8");
  console.log(
    "protocol:generate wrote desktop/src/generated/app-server.ts from protocol/app-server.schema.json.",
  );
}

main().catch((error) => {
  console.error(error instanceof Error ? (error.stack ?? error.message) : String(error));
  process.exitCode = 1;
});
