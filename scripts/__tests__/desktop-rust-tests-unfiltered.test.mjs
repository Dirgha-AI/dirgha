/**
 * Pins the desktop sidecar Rust gate to the full test suite.
 *
 * `desktop/src-tauri` is its own Cargo workspace, so the root `cargo test
 * --workspace` never reaches it. The desktop-rust-tests job used to run a
 * list of named `--lib <filter>` invocations; any test not matching a
 * substring was never executed (audit 2026-12-31, "Desktop sidecar CI runs
 * only named test filters").
 *
 * This guard is text-based (no YAML dependency, node builtins only) and
 * fails if a cargo test step filters the desktop suite, if the unfiltered
 * `cargo test --manifest-path src-tauri/Cargo.toml` step disappears, or if
 * the job drops out of the post-merge regression watcher.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const WORKFLOW = resolve(REPO_ROOT, ".github/workflows/ci-heavy.yml");
const JOB_NAME = "desktop-rust-tests";
const UNFILTERED = "cargo test --manifest-path src-tauri/Cargo.toml";

function workflowLines() {
  return readFileSync(WORKFLOW, "utf8").split("\n");
}

/** The job's YAML block: its header line through the next 2-space job key. */
function jobBlock() {
  const lines = workflowLines();
  const start = lines.findIndex((line) => new RegExp(`^  ${JOB_NAME}:\\s*$`).test(line));
  assert.notEqual(start, -1, `ci-heavy.yml has no ${JOB_NAME} job`);
  const end = lines.findIndex((line, i) => i > start && /^  [A-Za-z0-9_-]+:\s*$/.test(line));
  return lines.slice(start, end === -1 ? lines.length : end).join("\n");
}

function cargoTestCommands(block) {
  return block
    .split("\n")
    .filter((line) => /^\s+run:\s*cargo test/.test(line))
    .map((line) => line.replace(/^\s+run:\s*/, "").trim());
}

test("the desktop sidecar job runs the unfiltered Cargo test suite", () => {
  const commands = cargoTestCommands(jobBlock());
  assert.ok(
    commands.some((command) => command === UNFILTERED),
    `desktop-rust-tests must run \`${UNFILTERED}\``,
  );
});

test("no desktop sidecar cargo test step filters the suite", () => {
  const filtered = cargoTestCommands(jobBlock()).filter((command) => command !== UNFILTERED);
  assert.deepEqual(
    filtered,
    [],
    "desktop-rust-tests must not keep filtered cargo test steps: " + filtered.join(" | "),
  );
  const block = jobBlock();
  assert.ok(
    !/cargo test[^\n]*(--lib\b|--test\b|--bin\b|--examples\b|--\s+\S)/.test(block),
    "a cargo test invocation in desktop-rust-tests still names a test filter",
  );
});

test("desktop-rust-tests stays in the post-merge regression watcher", () => {
  assert.match(
    workflowLines().join("\n"),
    new RegExp(`^      - ${JOB_NAME}$`, "m"),
    `${JOB_NAME} must be listed in open-regression-issue needs`,
  );
});
