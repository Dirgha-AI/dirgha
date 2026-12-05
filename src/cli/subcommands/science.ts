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
 * under the cwd, or two levels up for a `desktop/`-style working directory.
 */
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { stdout, stderr } from "node:process";
import type { Subcommand, SubcommandCtx } from "./index.js";

function resolvePackageDir(cwd: string): string | null {
  const candidates = [
    path.resolve(cwd, "packages/science-kit"),
    path.resolve(cwd, "../../packages/science-kit"),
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
