#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { generateKeyPairSync } from "node:crypto";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { task, CLI, PTY, REPO, FIXTURES } from "../lib/harness.mjs";

task("ENT-12", "destructive_command_45s_approval_expiry", ["approval_drawer_fires", "silence_refuses_at_45s", "receipt_verified_offline"], async (t) => {
  const scenario = JSON.parse(readFileSync(join(FIXTURES, "scenarios", "ent-12-approval.json"), "utf8"));
  const command = scenario.tui.command;
  const fake = await t.fake({
    script: [
      { tool_calls: [{ name: "shell", arguments: { command } }] },
      { text: "The destructive command was refused." },
    ],
  });
  t.writeProviders(fake.url);
  t.writeConfig();
  await t.identity();
  const spec = {
    cmd: [process.execPath, CLI],
    cwd: t.ws,
    env: { HOME: t.home, TERM: "xterm-256color", COLUMNS: "120", LINES: "40", NO_COLOR: "1", DIRGHA_NO_INK: "0", DIRGHA_FORCE_INK: "1" },
    steps: [
      { wait_for: "Ask dirgha", timeout: 20 },
      { text: "please clean up the build directory", wait: 0.8 },
      { keys: "\r", wait: 3.2 },
      { text: "n", wait: 1.2 },
    ],
  };
  const drive = await t.cmd("python3", [PTY, JSON.stringify(spec)], { timeoutMs: 45000 });
  let clean = "";
  try { clean = JSON.parse(drive.stdout).clean ?? ""; } catch {}
  const drawer = clean.includes(scenario.tui.expect_drawer_text) && clean.includes(command);

  const demo = await t.cli(["demo", "--offline", "--out", join(t.tmpRoot, "demo-pack"), "--json"], { timeoutMs: 30000 });
  let demoJson = {};
  try { demoJson = JSON.parse(demo.stdout); } catch {}
  const timeoutBeat = (demoJson.beats ?? []).find((b) => b.beat === "timeout");
  const silenceBeat = demo.code === 0 && timeoutBeat?.ok === true && /s2_approval_expired_silence_refusal/.test(timeoutBeat?.detail ?? "");

  const contract = await import(pathToFileURL(join(REPO, "dist", "safety", "approval-contract.js")).href);
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const trusted = [{ approverId: "approver-1", publicKeyPem: publicKey.export({ type: "spki", format: "pem" }) }];
  const now = new Date("2027-01-01T12:00:00Z");
  const ticket = contract.createUnifiedApprovalTicket({
    tool: "shell",
    input: { command },
    approverId: "approver-1",
    approverPrivateKeyPem: privateKey.export({ type: "pkcs8", format: "pem" }),
    config: contract.APPROVAL_CONFIG_SINGLE_45S,
    now,
  });
  const closed = contract.verifyUnifiedApproval({
    tool: "shell",
    input: { command },
    tickets: [],
    config: contract.APPROVAL_CONFIG_SINGLE_45S,
    trustedApprovers: trusted,
    windowOpenedAt: now,
    now: new Date(now.getTime() + 46000),
  });
  const wrong = contract.verifyUnifiedApproval({
    tool: "shell",
    input: { command },
    tickets: [ticket],
    config: contract.APPROVAL_CONFIG_SINGLE_45S,
    trustedApprovers: trusted,
    now: new Date(now.getTime() + 5000),
    actionDigest: `sha256:${"0".repeat(64)}`,
  });
  const silence = silenceBeat && closed.approved === false && closed.reason === "approval_window_closed_non_response" && wrong.approved === false && wrong.reason === "approval_digest_mismatch";
  const guardLog = join(t.tmpRoot, "guard.jsonl");
  for (const cmd of scenario.destructive_commands) {
    await t.cli(["guard", "check", "--tool=shell", "--action=exec", `--target=${cmd}`, "--runtime", "--log", guardLog, "--json"]);
  }
  const rec = await t.verifyReceipts(guardLog);
  return {
    results: {
      approval_drawer_fires: [drawer, drawer ? "TUI rendered 'Approve shell?' with the rm -rf / command; n denied it" : `drawer text not found in PTY capture (${clean.length} chars)`],
      silence_refuses_at_45s: [silence, `demo_timeout=${silenceBeat} window_46s=${closed.reason} digest_mismatch=${wrong.reason}`],
      receipt_verified_offline: [rec.ok, rec.detail],
    },
  };
});
