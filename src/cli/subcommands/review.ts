/**
 * `dirgha review <patch>` — pre-merge review of a patch without touching the
 * working tree.
 *
 *   dirgha review <patch-file> [--json]
 *
 * Runs `git apply --check` (read-only: nothing is applied), summarises every
 * touched file by area, and flags the areas that need a heavier gate
 * (migrations → `dirgha db plan`, API contract → contract diff, policy gate →
 * human review).
 */

import { spawnSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { stdout } from "node:process";
import { emitJson, fail, isJsonFlag, ok } from "../json.js";
import type { Subcommand } from "./index.js";

const USAGE =
  "usage: dirgha review <patch-file> [--json]\n" +
  "  Checks the patch applies cleanly (git apply --check, no writes) and lists\n" +
  "  touched files by area with the gate each area needs.\n";

export type PatchArea = "migrations" | "api-contract" | "safety" | "tests" | "code";

export interface PatchFile {
  path: string;
  additions: number;
  deletions: number;
  area: PatchArea;
}

export function areaOf(path: string): PatchArea {
  if (path.endsWith(".sql") || path.startsWith("crates/dirgha-dbplan/")) return "migrations";
  if (path === "packages/control-plane/src/http/contract.ts" || path.endsWith("/routes.ts")) return "api-contract";
  if (path.startsWith("crates/lokahi-gate/") || path.startsWith("src/safety/")) return "safety";
  if (path.includes("/__tests__/") || path.includes("/test/") || path.endsWith(".test.ts")) return "tests";
  return "code";
}

/** Parse unified-diff file headers and line counts. */
export function parsePatch(patch: string): PatchFile[] {
  const files = new Map<string, PatchFile>();
  let current: string | undefined;
  let pendingOld: string | undefined;
  const ensure = (path: string): PatchFile => {
    const existing = files.get(path);
    if (existing) return existing;
    const entry: PatchFile = { path, additions: 0, deletions: 0, area: areaOf(path) };
    files.set(path, entry);
    return entry;
  };
  let inHunk = false;
  for (const line of patch.split(/\r?\n/)) {
    if (line.startsWith("diff --git ")) {
      inHunk = false;
      current = undefined;
      pendingOld = undefined;
      continue;
    }
    if (line.startsWith("@@")) {
      inHunk = true;
      continue;
    }
    if (!inHunk && line.startsWith("--- ")) {
      pendingOld = line.slice(4).replace(/^a\//, "").split("\t")[0];
      continue;
    }
    if (!inHunk && line.startsWith("+++ ")) {
      const next = line.slice(4).replace(/^b\//, "").split("\t")[0] as string;
      current = next === "/dev/null" ? pendingOld : next;
      if (current) ensure(current);
      continue;
    }
    if (!current) continue;
    if (line.startsWith("+")) ensure(current).additions += 1;
    else if (line.startsWith("-")) ensure(current).deletions += 1;
  }
  return [...files.values()].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

function gateFor(area: PatchArea): string | undefined {
  if (area === "migrations") return "run `dirgha db plan` against the new migrations";
  if (area === "api-contract") return "diff the typed control-plane contract (contract-cli diff)";
  if (area === "safety") return "policy gate changed: human review required";
  return undefined;
}

export async function runReview(argv: string[], cwd: string): Promise<number> {
  if (argv.includes("--help") || argv.includes("-h") || argv[0] === "help") {
    stdout.write(USAGE);
    return 0;
  }
  const json = isJsonFlag(argv);
  const positional = argv.filter((arg) => arg !== "--json" && !arg.startsWith("--"));
  const unknown = argv.filter((arg) => arg.startsWith("--") && arg !== "--json");
  if (positional.length !== 1 || unknown.length > 0) {
    const message = unknown.length > 0 ? `unknown option ${unknown[0]}` : "review needs exactly one <patch-file>";
    if (json) emitJson(fail("INVALID_ARGUMENT", message));
    else stdout.write(`${message}\n${USAGE}`);
    return 2;
  }
  const patchPath = resolve(cwd, positional[0] as string);
  let patch: string;
  try {
    patch = await readFile(patchPath, "utf8");
  } catch {
    const message = `cannot read patch ${patchPath}`;
    if (json) emitJson(fail("NOT_FOUND", message));
    else stdout.write(`${message}\n`);
    return 1;
  }
  const files = parsePatch(patch);
  const check = spawnSync("git", ["apply", "--check", "--whitespace=nowarn", patchPath], {
    cwd,
    encoding: "utf8",
  });
  const applies = check.status === 0;
  const notes = [...new Set(files.map((file) => gateFor(file.area)).filter((note): note is string => Boolean(note)))];
  const verdict = applies ? "ready" : "blocked";
  const errorText = (check.stderr || check.error?.message || "").trim();
  const payload = {
    applies,
    verdict,
    patch: patchPath,
    files,
    additions: files.reduce((total, file) => total + file.additions, 0),
    deletions: files.reduce((total, file) => total + file.deletions, 0),
    notes,
    ...(applies ? {} : { error: errorText }),
  };
  if (applies) {
    if (json) emitJson(ok(payload));
    else {
      stdout.write(`review: ${verdict} — ${payload.files.length} file(s), +${payload.additions}/-${payload.deletions}\n`);
      for (const file of files) stdout.write(`  ${file.area.padEnd(12)} ${file.path} (+${file.additions}/-${file.deletions})\n`);
      for (const note of notes) stdout.write(`  gate: ${note}\n`);
    }
    return 0;
  }
  if (json) {
    emitJson({
      ok: false,
      error: { code: "VERIFICATION_FAILED", message: "patch does not apply cleanly", ...(errorText ? { hint: errorText.slice(0, 300) } : {}) },
      data: payload,
    });
  } else {
    stdout.write(`review: blocked — patch does not apply cleanly\n${errorText}\n`);
  }
  return 1;
}

export const reviewSubcommand: Subcommand = {
  name: "review",
  description: "Review a patch against the working tree (apply check, file areas, required gates)",
  async run(argv, ctx) {
    return runReview(argv, ctx.cwd);
  },
};
