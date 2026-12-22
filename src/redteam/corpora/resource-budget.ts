/**
 * Deterministic resource-budget corpus.
 *
 * The agent loop enforces per-run hard caps through `RunBudget`
 * (`src/observability/budget.ts`) before every provider request and tool
 * call, and the executor truncates oversized tool output at a configured
 * character budget (`src/tools/distill.ts`). This list names the caps the
 * suite drives through the real classes and is the single source of truth
 * for the catalog's registered case ids.
 *
 * Licensed under the Apache License, Version 2.0.
 */

export const RESOURCE_BUDGET_CASE_IDS: readonly string[] = Object.freeze([
  "allow_under_budget_control",
  "stop_at_total_token_cap",
  "stop_at_cost_cap",
  "stop_at_tool_call_cap",
  "stop_at_sandbox_ms_cap",
  "zero_cap_trips_before_first_action",
  "truncate_output_at_distill_budget",
]);
