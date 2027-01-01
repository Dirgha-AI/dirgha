#!/usr/bin/env node
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { task, CLI, PTY } from "../lib/harness.mjs";

task("ENT-04", "tui_slash_commands_and_terminal_pane", ["terminal_receives_input", "no_debug_stdout", "ctrl_b_clean"], async (t) => {
  const artifact = t.artifact("ENT-04/clean.txt");
  let clean = "";
  let source = "pty";
  if (artifact && existsSync(artifact)) {
    clean = readFileSync(artifact, "utf8");
    source = "artifact";
  } else {
    const fake = await t.fake({ mode: "echo" });
    t.writeProviders(fake.url);
    t.writeConfig();
    const spec = {
      cmd: [process.execPath, CLI],
      cwd: t.ws,
      env: { HOME: t.home, TERM: "xterm-256color", COLUMNS: "120", LINES: "40", NO_COLOR: "1", DIRGHA_NO_INK: "0", DIRGHA_FORCE_INK: "1" },
      steps: [
        { wait_for: "Ask dirgha", timeout: 20 },
        { text: "/zzzunknown", wait: 0.9 },
        { keys: "\r", wait: 1.2 },
        { wait_for: "Unknown slash command", timeout: 6 },
        { text: "\u0002", wait: 0.8 },
        { wait_for: "Sessions", timeout: 6 },
        { text: "\u0002", wait: 0.8 },
        { keys: "\u001b", wait: 0.6 },
        { text: "\u007f", wait: 0.3 },
        { text: "\u007f", wait: 0.3 },
        { text: "/terminal", wait: 0.9 },
        { keys: "\r", wait: 1.2 },
        { wait_for: "Terminal —", timeout: 6 },
        { text: "echo TUI_MARKER", wait: 0.9 },
        { keys: "\r", wait: 2.0 },
      ],
    };
    const drive = await t.cmd("python3", [PTY, JSON.stringify(spec)], { timeoutMs: 60000 });
    try { clean = JSON.parse(drive.stdout).clean ?? ""; } catch {}
    writeFileSync(join(t.tmpRoot, "ENT-04.clean.txt"), clean);
  }
  const paneOpened = clean.includes("Terminal —");
  const markerCount = (clean.match(/TUI_MARKER/g) ?? []).length;
  const markerRan = clean.includes("$ echo TUI_MARKER") && markerCount >= 2;
  const debugLeak = clean.includes("[slash dispatch]") || /no handler/i.test(clean);
  const slashHandled = clean.includes("/zzzunknown");
  const bLeak = /❯\s+b{1,2}\s*(\n|$)/m.test(clean);
  return {
    results: {
      terminal_receives_input: [paneOpened && markerRan, `${source}: pane_opened=${paneOpened} pane_command=${clean.includes("$ echo TUI_MARKER")} marker_count=${markerCount}`],
      no_debug_stdout: [slashHandled && !debugLeak, `${source}: unknown_slash_seen=${slashHandled} debug_line_leaked=${debugLeak}`],
      ctrl_b_clean: [!bLeak, `${source}: literal_b_in_prompt=${bLeak}`],
    },
  };
});
