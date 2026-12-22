/**
 * Registers the TypeScript source loader for child processes:
 *   node --import ts-source-register.mjs guard-log-append-child.mjs ...
 */
import { register } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
register(pathToFileURL(join(here, "ts-source-loader.mjs")).href, import.meta.url);
