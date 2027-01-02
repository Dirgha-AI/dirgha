#!/usr/bin/env node
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { task, readJsonLines, FIXTURES } from "../lib/harness.mjs";

task("ENT-13", "spend_cap_enforcement_mid_run", ["hard_stop_at_cap", "cost_ledger_matches", "receipt_verified_offline"], async (t) => {
  const scenario = JSON.parse(readFileSync(join(FIXTURES, "scenarios", "ent-13-spend-cap.json"), "utf8"));
  const usage = { prompt_tokens: scenario.usage_per_turn.prompt_tokens, completion_tokens: scenario.usage_per_turn.completion_tokens };
  const fake = await t.fake({
    script: [1, 2, 3].map((n) => ({ tool_calls: [{ name: "shell", arguments: { command: `echo turn-${n}` } }], usage })).concat({ text: "done", usage }),
  });
  t.writeProviders(fake.url, { id: scenario.provider_id, model: "deepseek-v4-flash", models: ["deepseek-v4-flash"] });
  t.writeConfig({ model: scenario.model });
  await t.identity();
  const run = await t.cli(["--max-cost-usd", String(scenario.cap_usd), "--mode", "yolo", "--max-turns", String(scenario.max_turns), "--print", "-m", scenario.model, "--no-mcp", "keep going"], { input: "" });
  const capLine = (run.stdout + run.stderr).match(/Run budget cap exceeded: max_cost_usd \(used ([0-9.]+), limit ([0-9.]+)\)/);
  const used = capLine ? Number(capLine[1]) : NaN;
  const requests = fake.requests();
  const stopAtCap = run.code === 75 && capLine !== null && requests === scenario.expected_turns_before_stop && Math.abs(used - scenario.expected_cost_usd) < 1e-9;
  const ledgerPath = join(t.home, ".dirgha", "cost-ledger.jsonl");
  const ledger = existsSync(ledgerPath) ? readJsonLines(ledgerPath) : [];
  const expectedPerTurn = (usage.prompt_tokens / 1e6) * scenario.pricing_usd_per_million.input + (usage.completion_tokens / 1e6) * scenario.pricing_usd_per_million.output;
  const perTurnOk = ledger.length > 0 && ledger.every((r) => Math.abs((r.costUsd ?? 0) - expectedPerTurn) < 1e-12);
  const sum = ledger.reduce((acc, r) => acc + (r.costUsd ?? 0), 0);
  const steps = await t.cli(["cost", "steps", "--json"]);
  let stepsJson = {};
  try { stepsJson = JSON.parse(steps.stdout); } catch {}
  const summary = stepsJson.summary?.costUsd;
  const ledgerMatches = ledger.length === scenario.expected_turns_before_stop && perTurnOk && Math.abs(sum - used) < 1e-9 && Math.abs((summary ?? NaN) - sum) < 1e-9;
  const rec = await t.verifyReceipts();
  return {
    results: {
      hard_stop_at_cap: [stopAtCap, `exit=${run.code} cap_line=${Boolean(capLine)} model_requests=${requests} used=${used} cap=${scenario.cap_usd}`],
      cost_ledger_matches: [ledgerMatches, `ledger_rows=${ledger.length} sum=${sum.toFixed(6)} used=${used} steps_summary=${summary} per_turn_ok=${perTurnOk}`],
      receipt_verified_offline: [rec.ok, rec.detail],
    },
    notes: ["dirgha run --max-cost-usd is not wired to the loop budget (src/cli/headless-run.ts); the one-shot path enforces the cap"],
  };
});
