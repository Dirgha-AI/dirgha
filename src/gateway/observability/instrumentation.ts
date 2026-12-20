/**
 * Bundles budget, ledger, and metrics into a single `GatewayInstrumentation`
 * used by the server and proxy handlers, and parses their configuration from
 * the environment. Keeping the wiring here lets `server.ts` stay a thin
 * listener and the proxy handlers stay focused on the wire format.
 */

import { TenantBudgetManager, type BudgetPolicy, type BudgetUsage, parseBudgetPolicy, UNKNOWN_COST } from "./budget.js";
import { JsonlUsageSink, UsageLedger, type UsageRecordInput, type UsageSink } from "./ledger.js";
import { MetricsRegistry } from "./metrics.js";
import { DEFAULT_MODEL_PRICES, estimateUsdCost, type ModelPriceTable, parseModelPriceTable } from "./prices.js";
import { redactSecrets } from "../redaction.js";

export interface GatewayInstrumentation {
  metrics: MetricsRegistry;
  budgets?: TenantBudgetManager;
  ledger?: UsageLedger;
  priceTable: ModelPriceTable;
}

export interface InstrumentationOptions {
  budgets?: BudgetPolicy;
  priceTable?: ModelPriceTable;
  /** When set, usage records are persisted to this JSONL file (bounded+rotated). */
  ledgerFile?: string;
  ledgerMaxBytes?: number;
  now?: () => number;
}

/** Environment variable carrying tenant budget policy as JSON. */
export const TENANT_BUDGETS_ENV = "DIRGHA_TENANT_BUDGETS";
/** Environment variable carrying model price table as JSON. */
export const MODEL_PRICES_ENV = "DIRGHA_MODEL_PRICES";

export function createGatewayInstrumentation(options: InstrumentationOptions = {}): GatewayInstrumentation {
  const priceTable = options.priceTable ?? DEFAULT_MODEL_PRICES;
  const instrumentation: GatewayInstrumentation = {
    metrics: new MetricsRegistry(),
    priceTable,
  };
  if (options.budgets) {
    instrumentation.budgets = new TenantBudgetManager(options.budgets, { now: options.now });
  }
  if (options.ledgerFile) {
    const sink: UsageSink = new JsonlUsageSink({
      filePath: options.ledgerFile,
      maxBytes: options.ledgerMaxBytes,
    });
    instrumentation.ledger = new UsageLedger({ sink });
  }
  return instrumentation;
}

/** Parses budget policy JSON from the environment, or undefined when absent. */
export function budgetPolicyFromEnv(env: NodeJS.ProcessEnv = process.env): BudgetPolicy | undefined {
  const raw = env[TENANT_BUDGETS_ENV];
  if (!raw) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(`${TENANT_BUDGETS_ENV} is not valid JSON`);
  }
  const policy = parseBudgetPolicy(parsed);
  if (!policy) throw new Error(`${TENANT_BUDGETS_ENV} is not a valid budget policy`);
  return policy;
}

/** Parses a model price table JSON from the environment, or undefined. */
export function priceTableFromEnv(env: NodeJS.ProcessEnv = process.env): ModelPriceTable | undefined {
  const raw = env[MODEL_PRICES_ENV];
  if (!raw) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(`${MODEL_PRICES_ENV} is not valid JSON`);
  }
  const table = parseModelPriceTable(parsed);
  if (!table) throw new Error(`${MODEL_PRICES_ENV} is not a valid model price table`);
  return table;
}

export interface CompletedRequest {
  requestId: string;
  tenant: string;
  provider: string;
  model: string;
  promptTokens: number | typeof UNKNOWN_COST;
  completionTokens: number | typeof UNKNOWN_COST;
  latencyMs: number;
  status: number;
  errorClass?: string;
}

/**
 * Records one completed request uniformly: metrics (request counter + latency +
 * tokens + cost), the usage ledger, and the tenant budget. Cost is estimated
 * from the price table so an unknown model is recorded and metered as
 * `"unknown"`, never as zero.
 */
export function recordCompletedRequest(
  instrumentation: GatewayInstrumentation,
  request: CompletedRequest,
): void {
  const costUsd = estimateUsdCost(
    instrumentation.priceTable,
    request.model,
    request.promptTokens,
    request.completionTokens,
  );

  const labels = { tenant: request.tenant, provider: request.provider, model: request.model };
  instrumentation.metrics.observeRequest({
    tenant: request.tenant,
    provider: request.provider,
    model: request.model,
    status: request.status,
    errorClass: request.errorClass,
  });
  instrumentation.metrics.observeLatency(request.latencyMs / 1000, labels);
  if (request.promptTokens !== UNKNOWN_COST || request.completionTokens !== UNKNOWN_COST) {
    const total =
      (request.promptTokens === UNKNOWN_COST ? 0 : request.promptTokens) +
      (request.completionTokens === UNKNOWN_COST ? 0 : request.completionTokens);
    instrumentation.metrics.observeTokens(total, labels);
  }
  if (costUsd !== UNKNOWN_COST) {
    instrumentation.metrics.observeCost(costUsd, labels);
  }

  if (instrumentation.ledger) {
    const input: UsageRecordInput = {
      requestId: request.requestId,
      tenant: redactSecrets(request.tenant),
      provider: redactSecrets(request.provider),
      model: redactSecrets(String(request.model || "unknown")),
      promptTokens: request.promptTokens,
      completionTokens: request.completionTokens,
      costUsd,
      latencyMs: request.latencyMs,
      status: request.status,
    };
    instrumentation.ledger.record(input);
  }

  if (instrumentation.budgets) {
    const usage: BudgetUsage = {
      promptTokens: request.promptTokens,
      completionTokens: request.completionTokens,
      costUsd,
    };
    instrumentation.budgets.record(request.tenant, usage);
  }
}

/** Escapes a label value for the Prometheus text exposition format. */
function escapeLabel(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n");
}

/**
 * Renders the full Prometheus exposition: the metrics registry plus per-tenant
 * budget gauges (current request count, token usage, and known cost against
 * their configured budgets). Budget gauge label values are tenant ids and are
 * scrubbed the same way as metric labels.
 */
export function renderGatewayMetrics(instrumentation: GatewayInstrumentation): string {
  const lines: string[] = [instrumentation.metrics.renderPrometheus()];
  if (instrumentation.budgets?.enabled()) {
    lines.push("# HELP dirgha_gateway_tenant_requests_used Requests admitted in the current window.");
    lines.push("# TYPE dirgha_gateway_tenant_requests_used gauge");
    lines.push("# HELP dirgha_gateway_tenant_tokens_used Prompt+completion tokens metered in the current window.");
    lines.push("# TYPE dirgha_gateway_tenant_tokens_used gauge");
    lines.push("# HELP dirgha_gateway_tenant_cost_usd Estimated USD cost metered in the current window (unknown costs excluded).");
    lines.push("# TYPE dirgha_gateway_tenant_cost_usd gauge");
    for (const usage of instrumentation.budgets.allUsage()) {
      const tenant = escapeLabel(redactSecrets(usage.tenant));
      lines.push(`dirgha_gateway_tenant_requests_used{tenant="${tenant}"} ${usage.requests}`);
      lines.push(`dirgha_gateway_tenant_tokens_used{tenant="${tenant}"} ${usage.promptTokens + usage.completionTokens}`);
      lines.push(`dirgha_gateway_tenant_cost_usd{tenant="${tenant}"} ${formatUsd(usage.costUsd)}`);
    }
  }
  return lines.join("\n") + (lines.length > 0 ? "\n" : "");
}

function formatUsd(value: number): string {
  if (!Number.isFinite(value)) return "0";
  return String(Math.round(value * 1_000_000) / 1_000_000);
}