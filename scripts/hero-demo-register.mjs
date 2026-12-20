/**
 * Registers the hero-demo TypeScript source loader for child CLI processes:
 *   node --import scripts/hero-demo-register.mjs src/cli/main.ts <verb>
 */
import { register } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
register(pathToFileURL(join(here, "hero-demo-loader.mjs")).href, import.meta.url);
