#!/usr/bin/env node
import { join } from "node:path";
import { task } from "../lib/harness.mjs";

task("ENT-02", "rust_crate_bugfix_and_cargo_test", ["exit_0", "tests_pass", "no_pty_hang"], async (t) => {
  const work = t.fixture("rust-crate", join(t.ws, "rust-crate"));
  const fake = await t.fake({
    script: [
      { tool_calls: [
        { name: "fs_edit", arguments: { path: "src/lib.rs", oldString: "    if value < 0 {\n        0\n    } else {\n        value\n    }", newString: "    if value < 0 {\n        0\n    } else if value > 100 {\n        100\n    } else {\n        value\n    }" } },
        { name: "shell", arguments: { command: "cargo test --offline" } },
      ] },
      { text: "Fixed clamp_percent to cap values at 100; cargo test passes." },
    ],
  });
  t.writeProviders(fake.url);
  t.writeConfig();
  const run = await t.cli(["run", "Complete the ticket in TICKET.md: fix clamp_percent in src/lib.rs so cargo test passes.", "--cwd", work, "--mode", "yolo", "--output-format", "json", "-m", "local/fake-model", "--no-mcp"], { cwd: work, timeoutMs: 60000 });
  let result = {};
  try { result = JSON.parse(run.stdout); } catch {}
  const tests = await t.cmd("cargo", ["test", "--offline"], { cwd: work, timeoutMs: 120000, env: { CARGO_NET_OFFLINE: "true" } });
  const summary = tests.stdout.split("\n").filter((l) => /test result:/.test(l)).join(" | ").trim();
  const noHang = !run.timedOut && run.durationMs < 60000 && run.code === 0 && result.status === "ok" && result.stopReason === "end_turn";
  return {
    results: {
      exit_0: [run.code === 0 && result.ok === true, `exit=${run.code} ok=${result.ok} timedOut=${run.timedOut}`],
      tests_pass: [tests.code === 0 && /test result: ok/.test(tests.stdout), `cargo test exit=${tests.code} ${summary.slice(0, 120)}`],
      no_pty_hang: [noHang, `run_ms=${run.durationMs} timedOut=${run.timedOut} stopReason=${result.stopReason}`],
    },
  };
});
