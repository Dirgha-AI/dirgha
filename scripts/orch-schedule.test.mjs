/**
 * Tests for scripts/orch-schedule.mjs — run with:
 *   node --test scripts/orch-schedule.test.mjs
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  buildConflictGraph,
  buildSchedule,
  deriveItemFiles,
  itemsConflict,
  parseGitDiffNameOnly,
  ramAwareConcurrency,
  scheduleWaves,
} from "./orch-schedule.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SCRIPT = path.join(HERE, "orch-schedule.mjs");
const GiB = 1024 * 1024 * 1024;

/** Independent conflict check — does not reuse the module's conflict logic. */
function independentConflict(a, b) {
  if (a.branch && a.branch === b.branch) return true;
  const norm = (f) => f.replace(/\\/g, "/").replace(/^\.\//, "");
  const bFiles = new Set((b.files ?? []).map(norm));
  return (a.files ?? []).map(norm).some((f) => bFiles.has(f));
}

function assertNoOverlapWithinWaves(items, waves, cap) {
  const byId = new Map(items.map((i) => [i.id, i]));
  const placed = waves.flat();
  assert.deepEqual([...placed].sort(), items.map((i) => i.id).sort(), "every item placed exactly once");
  for (const wave of waves) {
    assert.ok(wave.length <= cap, `wave size ${wave.length} exceeds cap ${cap}`);
    for (let i = 0; i < wave.length; i++) {
      for (let j = i + 1; j < wave.length; j++) {
        assert.equal(
          independentConflict(byId.get(wave[i]), byId.get(wave[j])),
          false,
          `${wave[i]} and ${wave[j]} overlap inside a wave`,
        );
      }
    }
  }
}

const MIXED = [
  { id: "a", branch: "feat/a", files: ["src/a.ts", "src/shared.ts"] },
  { id: "b", branch: "feat/b", files: ["src/b.ts", "src/shared.ts"] },
  { id: "c", branch: "feat/a", files: ["src/c.ts"] },
  { id: "d", branch: "feat/d", files: ["src/d.ts"] },
  { id: "e", branch: "feat/e", files: ["src/e.ts", "src/d.ts"] },
];

test("no overlap within a wave (mixed branch + file conflicts)", () => {
  const waves = scheduleWaves(MIXED, { maxConcurrency: 12 });
  assertNoOverlapWithinWaves(MIXED, waves, 12);
  // a-b share a file, a-c share a branch, d-e share a file: none may co-run.
  assert.ok(waves.flat().length === 5);
});

test("minimum waves for simple graphs", () => {
  // Chain t1-t2-t3 (t1, t3 disjoint) -> 2 waves.
  const chain = [
    { id: "t1", branch: "b1", files: ["x.ts"] },
    { id: "t2", branch: "b2", files: ["x.ts", "y.ts"] },
    { id: "t3", branch: "b3", files: ["y.ts", "z.ts"] },
  ];
  assert.equal(scheduleWaves(chain, { maxConcurrency: 12 }).length, 2);

  const clique = [
    { id: "c1", branch: "b", files: [] },
    { id: "c2", branch: "b", files: [] },
    { id: "c3", branch: "b", files: [] },
  ];
  assert.equal(scheduleWaves(clique, { maxConcurrency: 12 }).length, 3);

  // Path a-b-c (a,c disjoint) -> 2 waves, a and c together.
  const pathItems = [
    { id: "p-a", branch: "ba", files: ["1.ts"] },
    { id: "p-b", branch: "bb", files: ["1.ts", "2.ts"] },
    { id: "p-c", branch: "bc", files: ["2.ts"] },
  ];
  const pathWaves = scheduleWaves(pathItems, { maxConcurrency: 12 });
  assert.equal(pathWaves.length, 2);
  // Grouping matters, wave positions do not: p-a and p-c together, p-b apart.
  const waveOf = (id) => pathWaves.findIndex((w) => w.includes(id));
  assert.equal(waveOf("p-a"), waveOf("p-c"));
  assert.notEqual(waveOf("p-a"), waveOf("p-b"));

  // Square cycle a-b-c-d-a -> 2 waves.
  const square = [
    { id: "s-a", branch: "s1", files: ["ab.ts", "ad.ts"] },
    { id: "s-b", branch: "s2", files: ["ab.ts", "bc.ts"] },
    { id: "s-c", branch: "s3", files: ["bc.ts", "cd.ts"] },
    { id: "s-d", branch: "s4", files: ["cd.ts", "ad.ts"] },
  ];
  assert.equal(scheduleWaves(square, { maxConcurrency: 12 }).length, 2);
});

test("branch overlap forces separation even with disjoint files", () => {
  const items = [
    { id: "one", branch: "feat/same", files: ["src/one.ts"] },
    { id: "two", branch: "feat/same", files: ["src/two.ts"] },
  ];
  assert.equal(itemsConflict(items[0], items[1]), true);
  const waves = scheduleWaves(items, { maxConcurrency: 12 });
  assert.equal(waves.length, 2);
  assertNoOverlapWithinWaves(items, waves, 12);
});

test("file overlap forces separation even on different branches", () => {
  const items = [
    { id: "one", branch: "feat/one", files: ["src/shared.ts"] },
    { id: "two", branch: "feat/two", files: ["src\\shared.ts"] }, // windows separators normalise
  ];
  assert.equal(itemsConflict(items[0], items[1]), true);
  assert.equal(scheduleWaves(items, { maxConcurrency: 12 }).length, 2);
  assertNoOverlapWithinWaves(items, scheduleWaves(items, { maxConcurrency: 12 }), 12);
});

test("max-concurrency cap is respected", () => {
  const items = Array.from({ length: 5 }, (_, i) => ({
    id: `w${i}`,
    branch: `feat/${i}`,
    files: [`src/${i}.ts`],
  }));
  const waves = scheduleWaves(items, { maxConcurrency: 2 });
  assert.equal(waves.length, 3); // ceil(5 / 2), no conflicts to force more
  assertNoOverlapWithinWaves(items, waves, 2);
});

test("deterministic output regardless of input order", () => {
  const forward = buildSchedule(MIXED, { maxConcurrency: 3 });
  const reversed = buildSchedule([...MIXED].reverse(), { maxConcurrency: 3 });
  const shuffledFiles = buildSchedule(
    MIXED.map((i) => ({ ...i, files: [...i.files].reverse().concat(i.files[0]) })),
    { maxConcurrency: 3 },
  );
  assert.deepEqual(reversed, forward);
  assert.deepEqual(shuffledFiles, forward);
  assert.deepEqual(buildConflictGraph(MIXED), buildConflictGraph([...MIXED].reverse()));
});

test("RAM-aware governor derives the cap from free memory", () => {
  // 4 GiB free at 1 GiB/worker -> 4; tiny free RAM -> min; huge -> max ceiling.
  assert.equal(ramAwareConcurrency({ totalBytes: 8 * GiB, freeBytes: 4 * GiB }), 4);
  assert.equal(ramAwareConcurrency({ totalBytes: 8 * GiB, freeBytes: 0.4 * GiB }), 1);
  assert.equal(ramAwareConcurrency({ totalBytes: 64 * GiB, freeBytes: 32 * GiB }), 12);
  assert.equal(ramAwareConcurrency({ totalBytes: 8 * GiB, freeBytes: 4 * GiB, perWorkerBytes: 2 * GiB }), 2);
  assert.equal(ramAwareConcurrency({ totalBytes: 8 * GiB, freeBytes: 0, min: 2 }), 2);

  // The governor feeds the scheduler when no explicit cap is given.
  const items = Array.from({ length: 6 }, (_, i) => ({ id: `g${i}`, branch: `feat/g${i}`, files: [`g${i}.ts`] }));
  const waves = scheduleWaves(items, { governor: { totalBytes: 8 * GiB, freeBytes: 2 * GiB } });
  assertNoOverlapWithinWaves(items, waves, 2);
  assert.equal(waves.length, 3);
});

test("validation: duplicate ids and bad caps are rejected", () => {
  assert.throws(() => scheduleWaves([{ id: "x" }, { id: "x" }]), /duplicate work item id/);
  assert.throws(() => scheduleWaves([{ id: "x" }], { maxConcurrency: 0 }), /maxConcurrency/);
  assert.throws(() => scheduleWaves([{ files: [] }]), /id/);
  assert.deepEqual(scheduleWaves([], { maxConcurrency: 2 }), []);
  assert.deepEqual(buildSchedule([], { maxConcurrency: 2 }).waveCount, 0);
});

test("git diff derivation: parse + per-branch args via injected runner", () => {
  assert.deepEqual(parseGitDiffNameOnly("src\\a.ts\r\nsrc/b.ts\n\nsrc\\a.ts\n"), ["src/a.ts", "src/b.ts"]);

  const calls = [];
  const runner = (args, cwd) => {
    calls.push({ args, cwd });
    return args[2].includes("...")
      ? "src/branch.ts\nsrc/shared.ts\n"
      : "src/worktree.ts\n";
  };
  const derived = deriveItemFiles(
    [
      { id: "branched", branch: "feat/x", files: [] },
      { id: "local", files: [] },
      { id: "on-base", branch: "main", files: [] },
    ],
    { baseRef: "main", cwd: "C:\\some\\repo", runner },
  );
  assert.deepEqual(calls, [
    { args: ["diff", "--name-only", "main...feat/x"], cwd: "C:\\some\\repo" },
    { args: ["diff", "--name-only", "main"], cwd: "C:\\some\\repo" },
    { args: ["diff", "--name-only", "main"], cwd: "C:\\some\\repo" },
  ]);
  assert.deepEqual(derived[0].files, ["src/branch.ts", "src/shared.ts"]);
  assert.deepEqual(derived[1].files, ["src/worktree.ts"]);

  // Rev specs such as HEAD~1 are valid base refs.
  deriveItemFiles([{ id: "x", branch: "feat/y" }], { baseRef: "HEAD~1", runner });
  assert.deepEqual(calls.at(-1).args, ["diff", "--name-only", "HEAD~1...feat/y"]);

  // Option-injection shapes are refused before any git invocation.
  assert.throws(() => deriveItemFiles([{ id: "x", branch: "-evil" }], { baseRef: "main", runner }), /unsafe/);
  assert.throws(() => deriveItemFiles([{ id: "x" }], { runner }), /baseRef/);
});

test("CLI: reads a JSON plan file and prints waves as JSON", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "orch-schedule-test-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const planPath = path.join(dir, "plan.json");
  fs.writeFileSync(planPath, JSON.stringify({ items: MIXED }));

  const res = spawnSync(process.execPath, [SCRIPT, planPath, "--max-concurrency", "2"], { encoding: "utf8" });
  assert.equal(res.status, 0, res.stderr);
  const out = JSON.parse(res.stdout);
  assert.equal(out.maxConcurrency, 2);
  assertNoOverlapWithinWaves(MIXED, out.waves, 2);
  assert.deepEqual(out.items.map((i) => i.id), MIXED.map((i) => i.id));

  // Stdin plan ("-") without an explicit cap still respects the 12 ceiling.
  const stdin = spawnSync(process.execPath, [SCRIPT, "-"], { input: JSON.stringify(MIXED), encoding: "utf8" });
  assert.equal(stdin.status, 0, stdin.stderr);
  assert.ok(JSON.parse(stdin.stdout).maxConcurrency >= 1);

  const bad = spawnSync(process.execPath, [SCRIPT, "--bogus"], { encoding: "utf8" });
  assert.notEqual(bad.status, 0);
  assert.match(bad.stderr, /unknown option/);
});
