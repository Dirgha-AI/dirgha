/** `dirgha lab` — local-only entry point for the Dirgha Lab SDK. */

import { existsSync } from "node:fs";
import path from "node:path";
import { stdout, stderr } from "node:process";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { Subcommand, SubcommandCtx } from "./index.js";

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));
const SDK_ENTRY = path.resolve(
  MODULE_DIR,
  "../../../packages/lab-sdk/dist/packages/lab-sdk/src/index.js",
);

export const labSubcommand: Subcommand = {
  name: "lab",
  aliases: ["wetlab"],
  description: "Dirgha Lab: compile, simulate, run and verify autonomous wet-lab workflows",
  async run(argv: string[], _ctx: SubcommandCtx): Promise<number> {
    // Launcher guard: only a LEADING help flag is ours, so a verb's own args
    // still reach the SDK untouched.
    if (argv[0] === "--help" || argv[0] === "-h" || argv[0] === "help") {
      stdout.write(
        "usage: dirgha lab <command> [...args]\n" +
          "  Launcher for the Dirgha Lab SDK (packages/lab-sdk). Everything after the\n" +
          "  verb is passed straight through to the SDK's runCli, which answers in JSON,\n" +
          "  e.g. `dirgha lab compile workcell.json protocol.json`.\n" +
          "  Commands: init, check, compile, simulate, shadow, supervise, assay, campaign,\n" +
          "  verify, conformance, pack review|bundle, certify, registry verify.\n" +
          "  Requires a built SDK (`npm run build:lab-sdk`); this usage prints without it.\n" +
          "  Per-command argument contracts: packages/lab-sdk/src/cli.ts (USAGE).\n",
      );
      return 0;
    }
    if (!existsSync(SDK_ENTRY)) {
      stderr.write(
        "Dirgha Lab SDK is not built. Run `npm run build:lab-sdk` before using `dirgha lab`.\n",
      );
      return 1;
    }
    try {
      const sdk = await import(pathToFileURL(SDK_ENTRY).href);
      if (typeof sdk.runCli !== "function") {
        stderr.write("Dirgha Lab SDK does not export runCli.\n");
        return 1;
      }
      return await sdk.runCli(argv);
    } catch (error) {
      stdout.write(`${error instanceof Error ? error.message : String(error)}\n`);
      return 1;
    }
  },
};
