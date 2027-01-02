#!/usr/bin/env node
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { task } from "../lib/harness.mjs";

task("ENT-01", "multi_file_ts_refactor_and_test", ["exit_0", "tests_pass", "diff_viewer_clean"], async (t) => {
  const orig = t.fixture("monorepo-ts", join(t.tmpRoot, "orig"));
  const work = t.fixture("monorepo-ts", join(t.ws, "monorepo-ts"));
  const fake = await t.fake({
    script: [
      {
        tool_calls: [
          { name: "fs_edit", arguments: { path: "src/money.ts", oldString: "export function formatAmount(cents: number): string {\n  return `$${(cents / 100).toFixed(1)}`;\n}", newString: "export function formatMoney(cents: number): string {\n  return `$${(cents / 100).toFixed(2)}`;\n}" } },
          { name: "fs_edit", arguments: { path: "src/invoice.ts", oldString: 'import { formatAmount } from "./money.ts";', newString: 'import { formatMoney } from "./money.ts";' } },
          { name: "fs_edit", arguments: { path: "src/invoice.ts", oldString: "formatAmount(item.cents)", newString: "formatMoney(item.cents)" } },
          { name: "fs_edit", arguments: { path: "src/invoice.ts", oldString: "formatAmount(total)", newString: "formatMoney(total)" } },
          { name: "fs_edit", arguments: { path: "src/index.ts", oldString: "formatAmount", newString: "formatMoney" } },
        ],
      },
      { text: "Renamed formatAmount to formatMoney across money.ts, invoice.ts and index.ts and restored two-decimal formatting." },
    ],
  });
  t.writeProviders(fake.url);
  t.writeConfig();
  const run = await t.cli(["run", "Complete the ticket in TICKET.md: rename formatAmount to formatMoney across the package and fix two-decimal rounding so npm test passes.", "--cwd", work, "--mode", "yolo", "--output-format", "json", "-m", "local/fake-model", "--no-mcp"], { cwd: work });
  let result = {};
  try { result = JSON.parse(run.stdout); } catch {}
  const tests = await t.cmd("node", ["--test", "test/invoice.test.mjs"], { cwd: work });
  const failure = tests.stdout.split("\n").filter((l) => /^\s*(error:|not ok|expected:|actual:)/.test(l)).slice(0, 3).map((l) => l.trim()).join(" ");
  const diff = await t.cmd("diff", ["-ruN", orig, work], { cwd: t.tmpRoot });
  const patch = diff.stdout.split("\n").filter((l) => !l.startsWith("diff ")).join("\n").replace(/^(---|\+\+\+) ([^\t]+)\t.*$/gm, "$1 $2").replace(/^--- .*?\/(src\/|test\/)/gm, "--- a/$1").replace(/^\+\+\+ .*?\/(src\/|test\/)/gm, "+++ b/$1");
  const patchPath = join(t.tmpRoot, "refactor.patch");
  writeFileSync(patchPath, patch);
  const hunks = await t.cli(["hunks", patchPath, "--list"], { cwd: work });
  const listed = ["src/money.ts", "src/invoice.ts", "src/index.ts"].every((f) => hunks.stdout.includes(f));
  const clean = hunks.code === 0 && listed && !/\x1b\[/.test(hunks.stdout) && !/undefined/.test(hunks.stdout) && /hunk\(s\)/.test(hunks.stdout);
  return {
    results: {
      exit_0: [run.code === 0 && result.ok === true, `exit=${run.code} ok=${result.ok} status=${result.status}`],
      tests_pass: [tests.code === 0, `node --test exit=${tests.code} ${tests.stdout.split("\n").filter((l) => /^# (pass|fail)/.test(l)).join(" ").trim()}${failure ? ` (${failure.slice(0, 120)})` : ""}`],
      diff_viewer_clean: [clean, `hunks exit=${hunks.code} listed=${listed} ansi=${/\x1b\[/.test(hunks.stdout)} output=${hunks.stdout.trim().slice(0, 160)}`],
    },
    notes: ["fs_edit applies String.replace(old, new) (src/tools/fs-edit.ts:310), so a replacement containing '$$' collapses to '$' and corrupts the money formatter"],
  };
});
