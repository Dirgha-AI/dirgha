/**
 * `dirgha science ...` — Dirgha Science Kit launcher.
 *
 * Ported into this monorepo with `packages/science-kit` (Apache-2.0) and
 * typechecked in-tree against the `Subcommand` interface below. The verb
 * spawns the Python package with argv passthrough (e.g. `dirgha science
 * problems list` -> `python -m science_kit.cli problems list`). All science
 * logic lives in the Python package; this verb is only a launcher so
 * customers can stay in their preferred CLI.
 *
 * Env: SCIENCE_KIT_PYTHON overrides the interpreter (default python or
 * python3 by platform). The package is resolved from `packages/science-kit`
 * in this order (first hit wins):
 *   1. `<cwd>/packages/science-kit` — repo checkout or a project that carries
 *      the package;
 *   2. `<cwd>/../../packages/science-kit` — a `desktop/`-style working directory;
 *   3. `<module dir>/../../../packages/science-kit` — the installed/packed
 *      layout. From `dist/cli/subcommands/` three levels up is the package root;
 *      from in-tree `src/cli/subcommands/` the same three levels up is that same
 *      repo root, so one candidate serves both layouts.
 */
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { stdout, stderr } from "node:process";
import { fileURLToPath } from "node:url";
import type { Subcommand, SubcommandCtx } from "./index.js";

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));

function resolvePackageDir(cwd: string): string | null {
  const candidates = [
    path.resolve(cwd, "packages/science-kit"),
    path.resolve(cwd, "../../packages/science-kit"),
    path.resolve(MODULE_DIR, "../../../packages/science-kit"),
  ];
  for (const c of candidates) {
    if (existsSync(path.join(c, "science_kit"))) return c;
  }
  return null;
}

export const scienceSubcommand: Subcommand = {
  name: "science",
  aliases: ["sci"],
  description: "Dirgha Science: verifiable autonomous research (sealed eval, signed envelopes)",
  async run(argv: string[], ctx: SubcommandCtx): Promise<number> {
    // Launcher guard: only a LEADING help flag is ours. Scanning the whole
    // argv the way `doctor` does would swallow the underlying CLI's own
    // help (`dirgha science problems list --help` must reach argparse).
    if (argv[0] === "--help" || argv[0] === "-h" || argv[0] === "help") {
      stdout.write(
        "usage: dirgha science <verb> [...args]\n" +
          "  Launcher for the Dirgha Science Kit (packages/science-kit). Everything after\n" +
          "  the verb is passed straight through to `python -m science_kit.cli`, so\n" +
          "  `dirgha science run my-task --out runs` is the same as calling it directly.\n" +
          "  Verbs: init, conformance, run, verify, pack, paper, import-robin, problems.\n" +
          "  For a verb's own help use `dirgha science <verb> --help` (e.g.\n" +
          "  `dirgha science problems list --help`); `python -m science_kit.cli --help`\n" +
          "  in a checkout lists every verb. SCIENCE_KIT_PYTHON overrides the interpreter\n" +
          "  (default `python` on Windows, `python3` elsewhere).\n",
      );
      return 0;
    }
    const pkgDir = resolvePackageDir(ctx.cwd);
    if (!pkgDir) {
      stderr.write("science-kit package not found (expected packages/science-kit)\n");
      return 1;
    }
    const python =
      process.env.SCIENCE_KIT_PYTHON ??
      (process.platform === "win32" ? "python" : "python3");
    const env = {
      ...process.env,
      PYTHONPATH: pkgDir + path.delimiter + (process.env.PYTHONPATH ?? ""),
    };
    const child = spawn(python, ["-m", "science_kit.cli", ...argv], {
      cwd: ctx.cwd,
      env,
      stdio: "inherit",
    });
    return new Promise<number>((resolve) => {
      child.on("close", (code) => resolve(code ?? 1));
      child.on("error", (err) => {
        stdout.write(`failed to launch ${python}: ${String(err)}\n`);
        resolve(1);
      });
    });
  },
};
