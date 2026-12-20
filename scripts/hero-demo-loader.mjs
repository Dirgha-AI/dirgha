/**
 * Minimal Node module loader for the hero demo.
 *
 * The hero demo runs directly from a source checkout (no build step) so a
 * developer can execute the governed-teammates path with one command. This
 * loader resolves relative `.js` specifiers to their `.ts` source and uses
 * Node's built-in TypeScript type transform (no extra dependency) to strip
 * types while preserving parameter properties and other transform-only syntax.
 *
 * This loader is only used by scripts/hero-demo.mjs and its test.
 */

import { existsSync, readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";

export async function resolve(specifier, context, nextResolve) {
  if (
    (specifier.startsWith("./") || specifier.startsWith("../")) &&
    specifier.endsWith(".js") &&
    context.parentURL?.startsWith("file:")
  ) {
    const parentPath = fileURLToPath(context.parentURL);
    const candidate = new URL(specifier.slice(0, -3) + ".ts", pathToFileURL(parentPath));
    if (existsSync(fileURLToPath(candidate))) {
      return { url: candidate.href, shortCircuit: true };
    }
  }
  return nextResolve(specifier, context);
}

export async function load(url, context, nextLoad) {
  if (url.startsWith("file:") && url.endsWith(".ts")) {
    const filename = fileURLToPath(url);
    const source = readFileSync(filename, "utf8");
    const output = stripTypeScriptTypes(source, {
      mode: "transform",
      sourceUrl: filename,
    });
    return { format: "module", source: output, shortCircuit: true };
  }
  return nextLoad(url, context);
}
