import { describe, it, expect, afterEach } from "vitest";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createCostLedger,
  exportLedgerSummary,
  readCostLedger,
  reconcileLedger,
  summarizeLedger,
} from "../ledger.js";

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("cost ledger reconciliation", () => {
  it("reconciles per-run/per-session totals to fixture totals at ±0", () => {
    const ledger = createCostLedger({
      now: () => new Date("2026-12-19T00:00:00.000Z"),
    });
    ledger.record({
      runId: "run-1",
      sessionId: "sess-a",
      provider: "anthropic",
      model: "claude-opus-4-7",
      inputTokens: 1000,
      outputTokens: 500,
      cachedTokens: 200,
    });
    ledger.record({
      runId: "run-1",
      sessionId: "sess-a",
      provider: "anthropic",
      model: "claude-opus-4-7",
      inputTokens: 200,
      outputTokens: 100,
    });
    ledger.record({
      runId: "run-2",
      sessionId: "sess-b",
      provider: "nvidia",
      model: "deepseek-ai/deepseek-v4-pro",
      inputTokens: 400,
      outputTokens: 100,
    });
    ledger.record({
      runId: "run-3",
      sessionId: "sess-b",
      provider: "acme",
      model: "unpriced-model",
      inputTokens: 50,
      outputTokens: 25,
    });

    const entries = ledger.entries();
    // Independent fixture totals from the catalogue rates (15/75/1.5 per M),
    // accounted in whole micro-USD so totals reconcile at ±0.
    const expectedCost =
      (1000 * 15 + 500 * 75 + 200 * 1.5 + 200 * 15 + 100 * 75) / 1_000_000;
    const expected = {
      inputTokens: 1650,
      outputTokens: 725,
      cachedTokens: 200,
      costUsd: expectedCost,
      unknownCostEntries: 1,
    };
    const reconciled = reconcileLedger(entries, expected);
    expect(reconciled.ok).toBe(true);
    expect(reconciled.deltas).toEqual({
      inputTokens: 0,
      outputTokens: 0,
      cachedTokens: 0,
      costUsd: 0,
      unknownCostEntries: 0,
    });

    const summary = summarizeLedger(entries);
    expect(summary.entries).toBe(4);
    expect(summary.runs).toBe(3);
    expect(summary.sessions).toBe(2);
    expect(summary.costUsd).toBe(expectedCost);
    expect(summary.unknownCostEntries).toBe(1);
    expect(summary.costComplete).toBe(false);
    const unknown = entries.find((e) => e.model === "unpriced-model")!;
    expect(unknown.costUsd).toBeNull();
    expect(unknown.costStatus).toBe("unknown");
    const free = entries.find((e) => e.model === "deepseek-ai/deepseek-v4-pro")!;
    expect(free.costUsd).toBe(0);
    expect(free.costStatus).toBe("free");
  });

  it("exports JSON and CSV summaries", () => {
    const ledger = createCostLedger();
    ledger.record({
      runId: "run-1",
      sessionId: "sess-a",
      provider: "anthropic",
      model: "claude-opus-4-7",
      inputTokens: 100,
      outputTokens: 50,
    });
    const entries = ledger.entries();
    const json = JSON.parse(exportLedgerSummary(entries, "json"));
    expect(json.entries).toBe(1);
    expect(json.runs).toBe(1);
    expect(json.sessions).toBe(1);
    expect(json.byModel[0].model).toBe("claude-opus-4-7");
    expect(json.bySession[0].sessionId).toBe("sess-a");

    const csv = exportLedgerSummary(entries, "csv");
    expect(csv).toContain("provider,model,entries,input_tokens,output_tokens,cached_tokens,cost_usd,unknown_cost_entries");
    expect(csv).toContain("anthropic,claude-opus-4-7,1,100,50,0,");
    expect(csv).toContain("TOTAL,,1,100,50,0,");
  });

  it("persists records as JSONL and reads them back", () => {
    const dir = mkdtempSync(join(tmpdir(), "dirgha-ledger-"));
    tempDirs.push(dir);
    const path = join(dir, "ledger.jsonl");
    const ledger = createCostLedger({ path });
    ledger.record({
      runId: "run-1",
      sessionId: "sess-a",
      provider: "anthropic",
      model: "claude-opus-4-7",
      inputTokens: 10,
      outputTokens: 20,
    });
    const raw = readFileSync(path, "utf8").trim().split("\n");
    expect(raw).toHaveLength(1);
    const loaded = readCostLedger(path);
    expect(loaded).toHaveLength(1);
    expect(loaded[0]?.runId).toBe("run-1");
    expect(reconcileLedger(loaded, {
      inputTokens: 10,
      outputTokens: 20,
      cachedTokens: 0,
      costUsd: loaded[0]!.costUsd!,
      unknownCostEntries: 0,
    }).ok).toBe(true);
  });
});
