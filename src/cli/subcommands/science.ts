/**
 * `dirgha science ...` — Dirgha Science engine launcher.
 *
 * Science stays a separate Python engine (`Dirgha-AI/science`, Apache-2.0);
 * this verb only launches it, so no science logic is re-implemented and no
 * verification happens in TypeScript. Resolution order:
 *
 *   1. an installed `dirgha_science` (importable without our vendored path) —
 *      `python -m dirgha_science.cli`, whatever version the user installed;
 *   2. the vendored snapshot in `packages/science-kit` — same module, resolved
 *      through `PYTHONPATH`, with a visible warning on stderr because the
 *      snapshot lags the installed engine.
 *
 * The vendored package directory is looked up as (first hit wins):
 *   1. `<cwd>/packages/science-kit` — repo checkout or a project that carries
 *      the package;
 *   2. `<cwd>/../../packages/science-kit` — a `desktop/`-style working directory;
 *   3. `<module dir>/../../../packages/science-kit` — the installed/packed
 *      layout. From `dist/cli/subcommands/` three levels up is the package root;
 *      from in-tree `src/cli/subcommands/` the same three levels up is that same
 *      repo root, so one candidate serves both layouts.
 *
 * Env: SCIENCE_KIT_PYTHON overrides the interpreter (default python on
 * Windows, python3 elsewhere).
 */
import { spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { stdout, stderr } from "node:process";
import { fileURLToPath } from "node:url";
import type { Subcommand, SubcommandCtx } from "./index.js";

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));

/** Python module both layouts expose: `<pkg>/dirgha_science/cli.py`. */
export const SCIENCE_MODULE = "dirgha_science";

/**
 * Vendored snapshot identity. The snapshot is upstream `0.1.0` at
 * `github.com/Dirgha-AI/science` `f4d7a9a0`; the suffix keeps two snapshots of
 * the same release distinguishable in the fallback warning.
 */
export const VENDORED_SCIENCE_VERSION = "0.1.0-snapshot.f4d7a9a0";

export type ScienceEngineKind = "installed" | "vendored" | "missing";

export interface ScienceEngine {
  kind: ScienceEngineKind;
  /** Interpreter used to launch the engine. */
  python: string;
  /** `python -m` target. */
  module: string;
  /** Vendored package root on PYTHONPATH, or null for an installed engine. */
  packageDir: string | null;
  /** Engine version when known. */
  version: string | null;
  /** One line describing the chosen engine; shown by `--version` and `modules`. */
  note: string;
}

/** The required fallback warning, verbatim. */
export function vendoredWarning(version: string): string {
  return (
    `science: using vendored Science Kit snapshot ${version} ` +
    "(installed dirgha_science not found) — core verbs only, no labs/research"
  );
}

function resolvePython(
  platform: NodeJS.Platform,
  env: Record<string, string | undefined>,
): string {
  const override = env.SCIENCE_KIT_PYTHON?.trim();
  if (override) return override;
  return platform === "win32" ? "python" : "python3";
}

export function resolvePackageDir(cwd: string): string | null {
  const candidates = [
    path.resolve(cwd, "packages/science-kit"),
    path.resolve(cwd, "../../packages/science-kit"),
    path.resolve(MODULE_DIR, "../../../packages/science-kit"),
  ];
  for (const c of candidates) {
    if (existsSync(path.join(c, "dirgha_science"))) return c;
  }
  return null;
}

/**
 * Importability probe: report the version of an installed `dirgha_science`, or
 * null when the module does not import. The vendored directory is stripped from
 * PYTHONPATH so a checkout's own snapshot can never masquerade as installed.
 */
export function probeInstalledScience(
  python: string,
  vendoredDir: string | null,
  env: Record<string, string | undefined> = process.env,
): string | null {
  const probeEnv: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (typeof value === "string") probeEnv[key] = value;
  }
  if (vendoredDir) {
    const kept = (env.PYTHONPATH ?? "")
      .split(path.delimiter)
      .filter((entry) => entry && path.resolve(entry) !== path.resolve(vendoredDir));
    probeEnv.PYTHONPATH = kept.join(path.delimiter);
  }
  const script =
    "import dirgha_science as m, sys; sys.stdout.write(getattr(m, '__version__', 'unknown'))";
  const result = spawnSync(python, ["-c", script], {
    cwd: tmpdir(),
    env: probeEnv,
    encoding: "utf8",
    timeout: 20_000,
    stdio: ["ignore", "pipe", "ignore"],
  });
  if (result.error || result.status !== 0) return null;
  const version = (result.stdout ?? "").trim();
  return version || "unknown";
}

export interface ResolveScienceOptions {
  cwd: string;
  env?: Record<string, string | undefined>;
  platform?: NodeJS.Platform;
  /** Test seam: report the installed engine version, or null when absent. */
  probe?: (python: string, vendoredDir: string | null) => string | null;
}

/** Decide which engine `dirgha science` should launch. */
export function resolveScienceEngine(opts: ResolveScienceOptions): ScienceEngine {
  const env = opts.env ?? process.env;
  const platform = opts.platform ?? process.platform;
  const python = resolvePython(platform, env);
  const packageDir = resolvePackageDir(opts.cwd);
  const probe = opts.probe ?? probeInstalledScience;
  const installed = probe(python, packageDir);
  if (installed) {
    return {
      kind: "installed",
      python,
      module: SCIENCE_MODULE,
      packageDir: null,
      version: installed,
      note: `science: using installed dirgha_science ${installed} (python -m ${SCIENCE_MODULE}.cli)`,
    };
  }
  if (packageDir) {
    return {
      kind: "vendored",
      python,
      module: SCIENCE_MODULE,
      packageDir,
      version: VENDORED_SCIENCE_VERSION,
      note: vendoredWarning(VENDORED_SCIENCE_VERSION),
    };
  }
  return {
    kind: "missing",
    python,
    module: SCIENCE_MODULE,
    packageDir: null,
    version: null,
    note: `science: engine not found (installed dirgha_science not found and packages/science-kit missing; set SCIENCE_KIT_PYTHON or pip install the engine)`,
  };
}

/** Engine resolution against the current directory, for `dirgha modules`. */
export function scienceEngineNote(): string {
  try {
    return resolveScienceEngine({ cwd: process.cwd() }).note;
  } catch {
    return "";
  }
}

const HELP =
  "usage: dirgha science <verb> [...args]\n" +
  "  Launcher for the Dirgha Science engine (python -m dirgha_science.cli). Everything\n" +
  "  after the verb is passed straight through, so `dirgha science run my-task --out runs`\n" +
  "  is the same as calling the engine directly.\n" +
  "  Core verbs: init, conformance, run, verify, pack, paper, import-robin, problems.\n" +
  "  Labs verbs (vendored/installed engine builds that ship labs): research, bench,\n" +
  "  hypotheses, molecules, radiomics, showcase.\n" +
  "  For a verb's own help use `dirgha science <verb> --help` (e.g.\n" +
  "  `dirgha science research --help`); `python -m dirgha_science.cli --help` lists\n" +
  "  every verb the engine has. `dirgha science --version` names the engine in use.\n" +
  "  SCIENCE_KIT_PYTHON overrides the interpreter (default `python` on Windows,\n" +
  "  `python3` elsewhere).\n";

export interface ScienceLaunchDeps {
  /** Test seam: resolved engine instead of probing. */
  engine?: ScienceEngine;
  /** Test seam: the actual process launch. */
  launch?: (engine: ScienceEngine, argv: string[], cwd: string) => Promise<number>;
}

function launchEngine(engine: ScienceEngine, argv: string[], cwd: string): Promise<number> {
  const vendoredPath = engine.packageDir
    ? engine.packageDir + path.delimiter + (process.env.PYTHONPATH ?? "")
    : process.env.PYTHONPATH;
  const env = { ...process.env, PYTHONPATH: vendoredPath };
  const child = spawn(engine.python, ["-m", `${engine.module}.cli`, ...argv], {
    cwd,
    env,
    stdio: "inherit",
  });
  return new Promise<number>((resolve) => {
    child.on("close", (code) => resolve(code ?? 1));
    child.on("error", (err) => {
      stdout.write(`failed to launch ${engine.python}: ${String(err)}\n`);
      resolve(1);
    });
  });
}

/** Launch the engine, or answer `--help` / `--version` without launching. */
export async function runScience(
  argv: string[],
  ctx: SubcommandCtx,
  deps: ScienceLaunchDeps = {},
): Promise<number> {
  // Launcher guard: only a LEADING help flag is ours. Scanning the whole argv
  // the way `doctor` does would swallow the engine's own help
  // (`dirgha science research --help` must reach argparse).
  if (argv[0] === "--help" || argv[0] === "-h" || argv[0] === "help") {
    stdout.write(HELP);
    return 0;
  }
  const engine = deps.engine ?? resolveScienceEngine({ cwd: ctx.cwd });
  if (argv[0] === "--version" || argv[0] === "-V") {
    stdout.write(`${engine.note}\n`);
    return engine.kind === "missing" ? 1 : 0;
  }
  if (engine.kind === "missing") {
    stderr.write(`${engine.note}\n`);
    return 1;
  }
  if (engine.kind === "vendored") {
    stderr.write(`${engine.note}\n`);
  }
  return (deps.launch ?? launchEngine)(engine, argv, ctx.cwd);
}

export const scienceSubcommand: Subcommand = {
  name: "science",
  aliases: ["sci"],
  description: "Dirgha Science: verifiable autonomous research (sealed eval, signed envelopes)",
  run(argv: string[], ctx: SubcommandCtx): Promise<number> {
    return runScience(argv, ctx);
  },
};
