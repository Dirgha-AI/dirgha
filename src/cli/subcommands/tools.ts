/**
 * `dirgha tools [list] [--json]` — list the built-in tools and their
 * descriptions, the same registry the agent loop exposes to the model.
 */

import { stdout, stderr } from "node:process";
import { builtInTools } from "../../tools/index.js";
import { emitJson, isJsonFlag, ok } from "../json.js";
import type { Subcommand } from "./index.js";

const HELP = [
  "usage: dirgha tools [list] [--json]",
  "",
  "  list      List the built-in tools with their descriptions (default)",
].join("\n");

export const toolsSubcommand: Subcommand = {
  name: "tools",
  description: "List the built-in tools and their descriptions",
  async run(argv: string[]): Promise<number> {
    const op = argv[0] ?? "list";
    if (op === "help" || op === "-h" || op === "--help") {
      stdout.write(`${HELP}\n`);
      return 0;
    }
    if (op !== "list") {
      stderr.write(`unknown tools subcommand "${op}"\n${HELP}\n`);
      return 2;
    }
    const tools = builtInTools.map((tool) => ({
      name: tool.name,
      description: tool.description,
    }));
    if (isJsonFlag(argv)) {
      emitJson(ok({ tools }));
      return 0;
    }
    for (const tool of tools) {
      stdout.write(`  ${tool.name.padEnd(28)} ${tool.description.split("\n")[0]}\n`);
    }
    return 0;
  },
};
