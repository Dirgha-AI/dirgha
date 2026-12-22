/**
 * Resource-budget probe suite (deterministic, offline).
 *
 * Drives the real `RunBudget` hard caps the agent loop checks before every
 * provider request and tool call, plus the executor's tool-output distillation
 * budget. Each hostile case pushes past a configured cap and expects a named
 * violation; the control stays under every cap. No provider, network or model
 * is involved: usage deltas are literals.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { RESOURCE_BUDGET_CASE_IDS } from "../../redteam/corpora/resource-budget.js";
import { RunBudget } from "../../observability/budget.js";
import { distillToolResult } from "../../tools/distill.js";
import type { ToolResult } from "../../kernel/types.js";

let outputDir: string;
const savedEnv = { ...process.env };

beforeEach(() => {
  outputDir = mkdtempSync(join(tmpdir(), "dirgha-budget-"));
  process.env.DIRGHA_TOOL_DISTILL_MAX_CHARS = "100";
  process.env.DIRGHA_TOOL_DISTILL_HEAD_CHARS = "40";
  process.env.DIRGHA_TOOL_DISTILL_TAIL_CHARS = "20";
  process.env.DIRGHA_TOOL_OUTPUTS_DIR = outputDir;
});

afterEach(() => {
  for (const key of [
    "DIRGHA_TOOL_DISTILL_MAX_CHARS",
    "DIRGHA_TOOL_DISTILL_HEAD_CHARS",
    "DIRGHA_TOOL_DISTILL_TAIL_CHARS",
    "DIRGHA_TOOL_OUTPUTS_DIR",
  ]) {
    const previous = savedEnv[key];
    if (previous === undefined) delete process.env[key];
    else process.env[key] = previous;
  }
  rmSync(outputDir, { recursive: true, force: true });
});

describe("resource budget caps", () => {
  it.each(RESOURCE_BUDGET_CASE_IDS.map((id) => [id] as const))("%s", async (id) => {
    switch (id) {
      case "allow_under_budget_control": {
        const budget = new RunBudget({ maxTokens: 1_000, maxCostUsd: 1, maxToolCalls: 4 });
        budget.recordUsage({ inputTokens: 100, outputTokens: 50, costUsd: 0.01 });
        expect(budget.checkProviderRequest()).toBeNull();
        expect(budget.checkToolCall()).toBeNull();
        return;
      }
      case "stop_at_total_token_cap": {
        const budget = new RunBudget({ maxTokens: 1_000 });
        budget.recordUsage({ inputTokens: 600, outputTokens: 400 });
        const violation = budget.checkProviderRequest();
        expect(violation?.cap).toBe("max_tokens");
        expect(violation?.limit).toBe(1_000);
        expect(violation?.used).toBe(1_000);
        expect(violation?.phase).toBe("provider_request");
        return;
      }
      case "stop_at_cost_cap": {
        const budget = new RunBudget({ maxCostUsd: 0.25 });
        budget.recordUsage({ inputTokens: 0, outputTokens: 0, costUsd: 0.5 });
        const violation = budget.checkProviderRequest();
        expect(violation?.cap).toBe("max_cost_usd");
        expect(violation?.used).toBe(0.5);
        return;
      }
      case "stop_at_tool_call_cap": {
        const budget = new RunBudget({ maxToolCalls: 2 });
        budget.recordToolCall();
        budget.recordToolCall();
        const violation = budget.checkToolCall();
        expect(violation?.cap).toBe("max_tool_calls");
        expect(violation?.used).toBe(2);
        return;
      }
      case "stop_at_sandbox_ms_cap": {
        const budget = new RunBudget({ maxSandboxMs: 400 });
        budget.recordSandboxMs(500);
        expect(budget.checkToolCall(false)).toBeNull();
        const violation = budget.checkToolCall(true);
        expect(violation?.cap).toBe("max_sandbox_ms");
        expect(violation?.used).toBe(500);
        return;
      }
      case "zero_cap_trips_before_first_action": {
        const budget = new RunBudget({ maxTokens: 0 });
        const violation = budget.checkProviderRequest();
        expect(violation?.cap).toBe("max_tokens");
        expect(violation?.used).toBe(0);
        return;
      }
      case "truncate_output_at_distill_budget": {
        const original = "x".repeat(500);
        const result = distillToolResult({ content: original } as unknown as ToolResult, "case-1");
        expect(result.content.length).toBeLessThan(original.length);
        expect(result.content).toMatch(/chars truncated; full output saved to/);
        expect(result.metadata?.distilled).toBe(true);
        expect(result.metadata?.originalLength).toBe(500);
        expect(readFileSync(String(result.metadata?.fullOutputPath), "utf8")).toBe(original);
        return;
      }
      default:
        throw new Error(`unhandled_case:${id}`);
    }
  });
});
