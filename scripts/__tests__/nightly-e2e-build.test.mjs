/**
 * Guards that every workflow job invoking the TypeScript CLI builds it first.
 *
 * `node bin/dirgha.mjs <verb>` dispatches to `dist/cli/main.js`; on a
 * source-only checkout it exits with "The TypeScript CLI is not built". The
 * nightly GPU certification job hit exactly that in GitHub Actions run
 * 51021630231 because it ran `npm ci` and then `gpu certify` with no build.
 *
 * This test reads every `.github/workflows/*.yml` file, splits it into job
 * blocks textually (no YAML dependency), ignores comment-only lines, and for
 * every job that invokes `node bin/dirgha.mjs` requires an `npm run build`
 * earlier in the same job. `npm run build:lab-sdk` does not qualify: it emits
 * the lab SDK, not `dist/cli/main.js`.
 *
 * It also pins the offline GPU certification command in nightly-e2e.yml, and
 * proves the checker catches a planted regression by deleting the build step
 * from that file's text in memory.
 */
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const WORKFLOWS_DIR = resolve(REPO_ROOT, ".github/workflows");

/** A direct TypeScript CLI invocation in a workflow command. */
const CLI_INVOCATION = /\bnode\s+(?:\.\/)?bin\/dirgha\.mjs\b/;

/**
 * A build that produces `dist/cli/main.js` (`npm run build`). The negative
 * lookahead rejects `npm run build:lab-sdk` and friends.
 */
const CLI_BUILD = /\bnpm run build(?![:\w-])/;

/**
 * Split a workflow's text into job blocks.
 *
 * Jobs live at exactly two spaces of indentation under a top-level `jobs:`.
 * Deeper lines belong to the current job; a non-indented, non-blank line ends
 * the jobs section. Comment-only lines are dropped so that commented-out
 * commands never count as executed.
 *
 * @param {string} text
 * @returns {Array<{ id: string, commands: string[] }>}
 */
export function parseJobs(text) {
  const jobs = [];
  let current = null;
  let inJobs = false;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/\s+$/, "");
    if (!inJobs) {
      if (/^jobs:\s*$/.test(line)) inJobs = true;
      continue;
    }
    if (line === "" || line.trimStart().startsWith("#")) continue;
    if (/^\S/.test(line)) break; // next top-level key ends the jobs section
    const job = /^ {2}([A-Za-z0-9_.-]+):\s*$/.exec(line);
    if (job) {
      current = { id: job[1], commands: [] };
      jobs.push(current);
      continue;
    }
    if (current) current.commands.push(line);
  }
  return jobs;
}

/**
 * Report jobs that invoke the CLI without building it first.
 *
 * @param {string} text
 * @param {string} source file name, for messages
 * @returns {string[]}
 */
export function auditWorkflowText(text, source) {
  const problems = [];
  for (const job of parseJobs(text)) {
    const cliIndex = job.commands.findIndex((line) => CLI_INVOCATION.test(line));
    if (cliIndex === -1) continue;
    const buildIndex = job.commands.findIndex((line) => CLI_BUILD.test(line));
    if (buildIndex === -1) {
      problems.push(`${source} job "${job.id}": invokes node bin/dirgha.mjs without npm run build`);
    } else if (buildIndex > cliIndex) {
      problems.push(`${source} job "${job.id}": npm run build comes after the CLI invocation`);
    }
  }
  return problems;
}

function workflowFiles() {
  return readdirSync(WORKFLOWS_DIR)
    .filter((name) => name.endsWith(".yml") || name.endsWith(".yaml"))
    .sort();
}

test("every workflow job builds the TS CLI before invoking node bin/dirgha.mjs", () => {
  const problems = [];
  let cliJobs = 0;
  for (const name of workflowFiles()) {
    const text = readFileSync(resolve(WORKFLOWS_DIR, name), "utf8");
    problems.push(...auditWorkflowText(text, name));
    cliJobs += parseJobs(text).filter((job) =>
      job.commands.some((line) => CLI_INVOCATION.test(line)),
    ).length;
  }
  assert.deepEqual(problems, []);
  // Non-vacuous: the repository really does invoke the CLI from workflows.
  assert.ok(cliJobs >= 2, `expected at least 2 CLI-invoking jobs, found ${cliJobs}`);
});

test("nightly-e2e.yml still runs the offline GPU certification", () => {
  const text = readFileSync(resolve(WORKFLOWS_DIR, "nightly-e2e.yml"), "utf8");
  const offline =
    "node bin/dirgha.mjs gpu certify examples/gpu-provider-starter/manifest.example.json --offline --json";
  assert.ok(
    text.split(/\r?\n/).some((line) => !line.trimStart().startsWith("#") && line.includes(offline)),
    `nightly-e2e.yml no longer runs: ${offline}`,
  );
});

test("the checker catches a missing build (planted regression)", () => {
  const path = resolve(WORKFLOWS_DIR, "nightly-e2e.yml");
  const text = readFileSync(path, "utf8");
  const withoutBuild = text
    .split(/\r?\n/)
    .filter((line) => !/^\s*run:\s*npm run build\s*$/.test(line))
    .join("\n");
  assert.notEqual(withoutBuild, text, "nightly-e2e.yml has no `run: npm run build` to remove");
  const problems = auditWorkflowText(withoutBuild, "nightly-e2e.yml");
  assert.ok(
    problems.some((problem) => problem.includes("gpu-provider-certification")),
    `checker did not flag the GPU job after removing its build:\n${problems.join("\n")}`,
  );
});
