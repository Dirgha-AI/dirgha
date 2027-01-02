#!/usr/bin/env node
import { task } from "../lib/harness.mjs";

task("ENT-05", "session_kill_and_short_id_resume", ["resume_accepts_8char_id", "state_restored"], async (t) => {
  const slow = await t.fake({ script: [{ delay_ms: 6000, text: "slow answer" }] });
  t.writeProviders(slow.url);
  t.writeConfig();
  const child = t.spawnCli(["run", "remember alpha-42", "--cwd", t.ws, "--mode", "yolo", "--output-format", "json", "-m", "local/fake-model", "--no-mcp"]);
  const files = await t.waitForSession(8000);
  child.kill("SIGKILL");
  slow.stop();
  const sid = files[0]?.replace(/\.jsonl$/, "") ?? "";
  const fast = await t.fake({ mode: "echo" });
  t.writeProviders(fast.url);
  t.writeConfig();
  const short = sid.slice(0, 8);
  const resume = await t.cli(["resume", short, "continue please", "--mode", "yolo", "-m", "local/fake-model", "--no-mcp"]);
  const exp = await t.cli(["export-session", sid, "-", "--format", "json"]);
  let exported = {};
  try { exported = JSON.parse(exp.stdout); } catch {}
  const raw = JSON.stringify(exported);
  const accepted = resume.code === 0 && !/not found/i.test(resume.stdout + resume.stderr);
  const restored = accepted && (exported.messages?.length ?? 0) >= 2 && raw.includes("alpha-42") && raw.includes("continue please") && raw.includes("FAKEMODEL saw:");
  return {
    results: {
      resume_accepts_8char_id: [accepted, `sid=${sid.slice(0, 8)} resume exit=${resume.code} ${(resume.stderr || resume.stdout).trim().slice(0, 120)}`],
      state_restored: [restored, `messages=${exported.messages?.length ?? 0} prior_turn=${raw.includes("alpha-42")} resumed_turn=${raw.includes("FAKEMODEL saw:") && raw.includes("continue please")}`],
    },
  };
});
