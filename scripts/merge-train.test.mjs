/**
 * Tests for scripts/merge-train.mjs - run with:
 *   node --test scripts/merge-train.test.mjs
 *
 * The end-to-end cases build tiny synthetic git repositories in the temp
 * directory (no network, no real repo) so merge simulation, stack detection,
 * conflict grouping, the bounded limit and source-repo immutability are all
 * exercised against real git behaviour.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  buildMergePlan,
  conflictHotSpots,
  detectExplicitStacks,
  groupConflicts,
  parseArgs,
  parseBranchList,
  runMergeTrain,
  topoOrder,
} from "./merge-train.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SCRIPT = path.join(HERE, "merge-train.mjs");

/* ------------------------------------------------------------------ */
/* synthetic repo helpers                                             */
/* ------------------------------------------------------------------ */

function git(cwd, args) {
  const result = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (result.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed in ${cwd}: ${result.stderr || result.stdout}`);
  }
  return result.stdout;
}

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeRepo() {
  const dir = makeTempDir("merge-train-test-");
  git(dir, ["init", "-q", "-b", "main"]);
  git(dir, ["config", "user.email", "test@example.com"]);
  git(dir, ["config", "user.name", "Merge Train Test"]);
  git(dir, ["config", "commit.gpgsign", "false"]);
  fs.writeFileSync(path.join(dir, "shared.txt"), "one\ntwo\nthree\n");
  fs.writeFileSync(path.join(dir, "base.txt"), "base\n");
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-q", "-m", "initial"]);
  return dir;
}

function commitFiles(dir, files, message) {
  for (const [file, content] of Object.entries(files)) {
    const target = path.join(dir, file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content);
  }
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-q", "-m", message]);
}

function makeBranch(dir, name, base, files, message = name) {
  git(dir, ["checkout", "-q", "-B", name, base]);
  commitFiles(dir, files, message);
}

function snapshotRepo(dir) {
  return {
    head: git(dir, ["rev-parse", "HEAD"]).trim(),
    refs: git(dir, ["for-each-ref", "--format=%(refname) %(objectname)"]).trim(),
    status: git(dir, ["status", "--porcelain"]).trim(),
  };
}

/**
 * main: shared.txt "one/two/three", base.txt
 *   feat/a  adds a.txt
 *   feat/b  from feat/a, adds b.txt        (stack a -> b)
 *   feat/g  from feat/b, adds g.txt        (stack b -> g, and a -> g)
 *   feat/e  rewrites shared.txt line 1
 *   feat/f  rewrites shared.txt line 1     (conflicts with e once merged)
 *   feat/d  rewrites shared.txt line 1     (conflicts with e once merged)
 */
function makeTrainRepo() {
  const dir = makeRepo();
  makeBranch(dir, "feat/e", "main", { "shared.txt": "E\ntwo\nthree\n" });
  makeBranch(dir, "feat/a", "main", { "a.txt": "a\n" });
  makeBranch(dir, "feat/b", "feat/a", { "b.txt": "b\n" });
  makeBranch(dir, "feat/g", "feat/b", { "g.txt": "g\n" });
  makeBranch(dir, "feat/f", "main", { "shared.txt": "F\ntwo\nthree\n" });
  makeBranch(dir, "feat/d", "main", { "shared.txt": "D\ntwo\nthree\n" });
  git(dir, ["checkout", "-q", "main"]);
  return dir;
}

const TRAIN_ENTRIES = [
  { branch: "feat/e", number: 1 },
  { branch: "feat/a", number: 2 },
  { branch: "feat/f", number: 3 },
  { branch: "feat/d", number: 4 },
  { branch: "feat/b", number: 5, body: "stacked on #2" },
  { branch: "feat/g", number: 6 },
];

/* ------------------------------------------------------------------ */
/* input parsing                                                      */
/* ------------------------------------------------------------------ */

test("parseBranchList reads gh pr list JSON", () => {
  const json = JSON.stringify([
    { number: 129, headRefName: "feat/sandbox-adapter-v2", title: "sandbox", body: "on #124", createdAt: "2026-12-01T00:00:00Z", mergeable: "MERGEABLE" },
    { number: 145, headRefName: "feat/sandbox-redteam", title: "redteam", body: "", createdAt: "2026-12-02T00:00:00Z" },
  ]);
  const entries = parseBranchList(json);
  assert.equal(entries.length, 2);
  assert.deepEqual(entries[0], {
    branch: "feat/sandbox-adapter-v2",
    number: 129,
    title: "sandbox",
    body: "on #124",
    createdAt: "2026-12-01T00:00:00Z",
    mergeable: "MERGEABLE",
    baseRefName: null,
  });
  assert.equal(entries[1].branch, "feat/sandbox-redteam");
});

test("parseBranchList reads plain lists, comments and PR numbers", () => {
  const entries = parseBranchList(
    [
      "# a comment line",
      "",
      "feat/one",
      "feat/two #12",
      "#13 feat/three some title words",
      "feat/one",
    ].join("\n"),
  );
  assert.deepEqual(entries.map((entry) => entry.branch), ["feat/one", "feat/two", "feat/three"]);
  assert.equal(entries[1].number, 12);
  assert.equal(entries[2].number, 13);
  assert.equal(entries[2].title, "some title words");
});

test("parseArgs handles flags, inline values, repeats and rejects bad input", () => {
  const options = parseArgs([
    "--repo", "/tmp/repo",
    "--branches", "prs.json",
    "--branches=feat/x,feat/y",
    "--limit=5",
    "--dry-run",
    "--oldest-first",
    "--no-ancestry",
  ]);
  assert.equal(options.repo, "/tmp/repo");
  assert.deepEqual(options.branches, ["prs.json", "feat/x,feat/y"]);
  assert.equal(options.limit, 5);
  assert.equal(options.dryRun, true);
  assert.equal(options.oldestFirst, true);
  assert.equal(options.noAncestry, true);
  assert.throws(() => parseArgs(["--limit", "0"]), /positive integer/);
  assert.throws(() => parseArgs(["--nope"]), /unknown argument/);
  assert.throws(() => parseArgs(["--repo"]), /requires a value/);
});

/* ------------------------------------------------------------------ */
/* stacked-branch detection                                           */
/* ------------------------------------------------------------------ */

test("detectExplicitStacks follows PR notes and ignores unknown or self references", () => {
  const edges = detectExplicitStacks([
    { branch: "feat/one", number: 10, body: "" },
    { branch: "feat/two", number: 11, body: "Stacked on #10" },
    { branch: "feat/three", number: 12, body: "depends on #11 and #999" },
    { branch: "feat/four", number: 13, body: "on #10" },
    { branch: "feat/five", number: 14, body: "depends on #14" },
  ]);
  const pairs = edges.map((edge) => `${edge.from}->${edge.to}`).sort();
  assert.deepEqual(pairs, ["feat/one->feat/four", "feat/one->feat/two", "feat/two->feat/three"]);
  assert.ok(edges.every((edge) => edge.kind === "explicit"));
});

test("topoOrder puts stack bases first and reports cycles", () => {
  const nodes = ["c", "a", "b"];
  const edges = [
    { from: "a", to: "b" },
    { from: "b", to: "c" },
  ];
  const { order, cyclic } = topoOrder(nodes, edges, (node) => nodes.indexOf(node));
  assert.deepEqual(order, ["a", "b", "c"]);
  assert.deepEqual(cyclic, []);

  const cyclicOrder = topoOrder(["x", "y"], [{ from: "x", to: "y" }, { from: "y", to: "x" }]);
  assert.deepEqual(cyclicOrder.cyclic, ["x", "y"]);
  assert.deepEqual([...cyclicOrder.order].sort(), ["x", "y"]);
});

/* ------------------------------------------------------------------ */
/* conflict grouping                                                  */
/* ------------------------------------------------------------------ */

test("groupConflicts and conflictHotSpots group by the hottest file", () => {
  const results = [
    { branch: "b1", status: "conflict", conflictingFiles: ["CHANGELOG.md", "src/a.ts"], index: 0 },
    { branch: "b2", status: "conflict", conflictingFiles: ["CHANGELOG.md"], index: 1 },
    { branch: "b3", status: "conflict", conflictingFiles: ["src/a.ts", "schema.sql"], index: 2 },
    { branch: "b4", status: "clean", conflictingFiles: [], index: 3 },
  ];
  const groups = groupConflicts(results);
  assert.equal(groups.length, 2);
  assert.equal(groups[0].file, "CHANGELOG.md");
  assert.deepEqual(groups[0].branches.map((result) => result.branch), ["b2", "b1"]);
  assert.deepEqual(groups[1].branches.map((result) => result.branch), ["b3"]);

  const hotSpots = conflictHotSpots(results);
  assert.deepEqual(hotSpots.map((spot) => spot.file), ["CHANGELOG.md", "src/a.ts", "schema.sql"]);
  assert.equal(hotSpots[0].branches.length, 2);
});

test("buildMergePlan orders stacked first, then clean, then conflict groups", () => {
  const results = [
    { branch: "feat/clean", status: "clean", conflictingFiles: [], index: 0 },
    { branch: "feat/base", status: "clean", conflictingFiles: [], index: 1 },
    { branch: "feat/tip", status: "clean", conflictingFiles: [], index: 2 },
    { branch: "feat/stack-clash", status: "conflict", conflictingFiles: ["CHANGELOG.md"], index: 3 },
    { branch: "feat/clash", status: "conflict", conflictingFiles: ["CHANGELOG.md"], index: 4 },
  ];
  const plan = buildMergePlan({
    results,
    edges: [
      { from: "feat/base", to: "feat/tip", kind: "ancestry" },
      { from: "feat/base", to: "feat/stack-clash", kind: "explicit" },
    ],
  });
  assert.deepEqual(plan.sections.stacked, ["feat/base", "feat/tip", "feat/stack-clash"]);
  assert.deepEqual(plan.sections.clean, ["feat/clean"]);
  // A stacked branch is listed once, in the stack section - not again in a group.
  assert.deepEqual(plan.sections.conflicts.map((group) => group.file), ["CHANGELOG.md"]);
  assert.deepEqual(plan.sections.conflicts[0].branches.map((result) => result.branch), ["feat/clash"]);
  assert.deepEqual(
    plan.order.map((item) => item.branch),
    ["feat/base", "feat/tip", "feat/stack-clash", "feat/clean", "feat/clash"],
  );
  assert.equal(new Set(plan.order.map((item) => item.branch)).size, plan.order.length);
});

/* ------------------------------------------------------------------ */
/* end-to-end simulation                                              */
/* ------------------------------------------------------------------ */

test("runMergeTrain simulates the train, detects stacks and groups conflicts", () => {
  const repo = makeTrainRepo();
  const scratch = path.join(makeTempDir("merge-train-scratch-"), "clone");
  try {
    const plan = runMergeTrain({
      repo,
      entries: TRAIN_ENTRIES,
      scratch,
      now: new Date("2026-01-02T03:04:05Z"),
    });

    assert.equal(plan.counts.total, 6);
    assert.equal(plan.counts.clean, 4); // e, a, b, g
    assert.equal(plan.counts.conflict, 2); // f, d
    assert.equal(plan.counts.missing, 0);

    const edge = (from, to) => plan.edges.find((item) => item.from === from && item.to === to);
    assert.equal(edge("feat/a", "feat/b")?.kind, "explicit", "PR note wins over ancestry");
    assert.equal(edge("feat/b", "feat/g")?.kind, "ancestry");
    assert.equal(edge("feat/a", "feat/g")?.kind, "ancestry");

    const stacked = plan.sections.stacked;
    assert.ok(stacked.indexOf("feat/a") < stacked.indexOf("feat/b"));
    assert.ok(stacked.indexOf("feat/b") < stacked.indexOf("feat/g"));

    assert.equal(plan.sections.conflicts.length, 1);
    assert.equal(plan.sections.conflicts[0].file, "shared.txt");
    assert.deepEqual(
      plan.sections.conflicts[0].branches.map((result) => result.branch).sort(),
      ["feat/d", "feat/f"],
    );
    assert.equal(plan.hotSpots[0].file, "shared.txt");
    assert.equal(plan.hotSpots[0].branches.length, 2);

    assert.match(plan.markdown, /^# Merge train plan/);
    assert.match(plan.markdown, /## Conflict hot spots/);
    assert.ok(!fs.existsSync(scratch), "scratch clone is removed by default");
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(path.dirname(scratch), { recursive: true, force: true });
  }
});

test("runMergeTrain --limit bounds the simulation and marks the rest skipped", () => {
  const repo = makeTrainRepo();
  const scratch = path.join(makeTempDir("merge-train-scratch-"), "clone");
  try {
    const plan = runMergeTrain({ repo, entries: TRAIN_ENTRIES, scratch, limit: 2 });
    assert.equal(plan.counts.analyzed, 2);
    assert.equal(plan.counts.total, 6);
    assert.equal(plan.counts.skipped, 4);
    const byBranch = new Map(plan.branches.map((result) => [result.branch, result.status]));
    assert.equal(byBranch.get("feat/e"), "clean");
    assert.equal(byBranch.get("feat/a"), "clean");
    for (const branch of ["feat/f", "feat/d", "feat/b", "feat/g"]) {
      assert.equal(byBranch.get(branch), "skipped");
    }
    assert.equal(plan.counts.conflict, 0);
    assert.match(plan.markdown, /skipped \(limit\)/);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(path.dirname(scratch), { recursive: true, force: true });
  }
});

test("runMergeTrain never mutates the source repository", () => {
  const repo = makeTrainRepo();
  const scratch = path.join(makeTempDir("merge-train-scratch-"), "clone");
  try {
    const before = snapshotRepo(repo);
    runMergeTrain({ repo, entries: TRAIN_ENTRIES, scratch });
    const after = snapshotRepo(repo);
    assert.deepEqual(after, before);
    assert.equal(git(repo, ["branch", "--list", "merge-train*"]).trim(), "");
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(path.dirname(scratch), { recursive: true, force: true });
  }
});

test("runMergeTrain --dry-run writes no report file", () => {
  const repo = makeTrainRepo();
  const root = makeTempDir("merge-train-scratch-");
  const out = path.join(root, "plan.md");
  try {
    const plan = runMergeTrain({ repo, entries: TRAIN_ENTRIES, scratch: path.join(root, "clone"), dryRun: true, out });
    assert.ok(plan.markdown.includes("# Merge train plan"));
    assert.ok(!fs.existsSync(out), "dry run must not write the output file");
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("CLI prints the plan for a bounded dry run", () => {
  const repo = makeTrainRepo();
  const root = makeTempDir("merge-train-cli-");
  const branchesFile = path.join(root, "branches.txt");
  fs.writeFileSync(branchesFile, TRAIN_ENTRIES.map((entry) => entry.branch).join("\n"));
  try {
    const result = spawnSync(
      process.execPath,
      [SCRIPT, "--repo", repo, "--branches", branchesFile, "--scratch", path.join(root, "clone"), "--dry-run", "--limit", "3"],
      { encoding: "utf8" },
    );
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /^# Merge train plan/);
    assert.match(result.stdout, /skipped \(limit\)/);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(root, { recursive: true, force: true });
  }
});
