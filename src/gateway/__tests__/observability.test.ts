import { afterAll, describe, expect, it } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  TenantBudgetManager,
  parseBudgetPolicy,
  type BudgetPolicy,
} from "../observability/budget.js";
import {
  JsonlUsageSink,
  MemoryUsageSink,
  UsageLedger,
  USAGE_GENESIS_HASH,
  computeUsageHash,
  verifyUsageLedger,
} from "../observability/ledger.js";
import {
  DEFAULT_MODEL_PRICES,
  estimateUsdCost,
  parseModelPriceTable,
} from "../observability/prices.js";
import { MetricsRegistry, statusClass } from "../observability/metrics.js";
import { newRequestId, readRequestId, resolveRequestId } from "../observability/trace.js";
import {
  createGatewayInstrumentation,
  recordCompletedRequest,
  budgetPolicyFromEnv,
  priceTableFromEnv,
} from "../observability/instrumentation.js";

const tempDirs: string[] = [];
function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dirgha-gw-obs-"));
  tempDirs.push(dir);
  return dir;
}
afterAll(() => {
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function fixedClock(startMs = 1_000_000): { now: () => number; advance: (ms: number) => void } {
  let t = startMs;
  return { now: () => t, advance: (ms) => { t += ms; } };
}

const TNS_POLICY: BudgetPolicy = {
  tenants: {
    acme: { requests: 10, windowMs: 60_000, tokenBudget: 1000, usdBudget: 1.0 },
    small: { requests: 2, windowMs: 1000, tokenBudget: 50 },
  },
  unknownTenant: "deny",
};

describe("TenantBudgetManager", () => {
  it("admits requests up to the rate cap, then 429 with Retry-After", () => {
    const clock = fixedClock();
    const mgr = new TenantBudgetManager({ tenants: { a: { requests: 3, windowMs: 10_000 } } }, { now: clock.now });
    expect(mgr.admit("a")).toMatchObject({ allowed: true });
    expect(mgr.admit("a")).toMatchObject({ allowed: true });
    expect(mgr.admit("a")).toMatchObject({ allowed: true });
    const denied = mgr.admit("a");
    expect(denied).toMatchObject({ allowed: false, reason: "rate_limited" });
    if (!denied.allowed) {
      expect(denied.retryAfterSec).toBeGreaterThan(0);
      expect(denied.tenant).toBe("a");
    }
  });

  it("resets the window when the fake clock advances past it", () => {
    const clock = fixedClock();
    const mgr = new TenantBudgetManager({ tenants: { a: { requests: 1, windowMs: 1000 } } }, { now: clock.now });
    expect(mgr.admit("a")).toMatchObject({ allowed: true });
    expect(mgr.admit("a")).toMatchObject({ allowed: false, reason: "rate_limited" });
    clock.advance(1001);
    expect(mgr.admit("a")).toMatchObject({ allowed: true });
  });

  it("fails closed on an unknown tenant by default", () => {
    const mgr = new TenantBudgetManager({ tenants: { a: { requests: 5, windowMs: 1000 } } });
    expect(mgr.admit("nobody")).toMatchObject({ allowed: false, reason: "unknown_tenant" });
  });

  it("allows unknown tenants when explicitly allowed with a default limit", () => {
    const mgr = new TenantBudgetManager({
      tenants: { a: { requests: 1, windowMs: 1000 } },
      unknownTenant: "allow",
      defaultLimit: { requests: 2, windowMs: 1000 },
    });
    expect(mgr.admit("nobody")).toMatchObject({ allowed: true });
  });

  it("exhausts the token budget and denies the next admission", () => {
    const clock = fixedClock();
    const mgr = new TenantBudgetManager(TNS_POLICY, { now: clock.now });
    expect(mgr.admit("small")).toMatchObject({ allowed: true });
    mgr.record("small", { promptTokens: 40, completionTokens: 20, costUsd: 0.001 });
    const denied = mgr.admit("small");
    expect(denied).toMatchObject({ allowed: false, reason: "token_budget_exceeded" });
    if (!denied.allowed) expect(denied.retryAfterSec).toBeGreaterThan(0);
  });

  it("exhausts the USD budget and denies the next admission", () => {
    const clock = fixedClock();
    const mgr = new TenantBudgetManager({
      tenants: { acme: { requests: 100, windowMs: 60_000, usdBudget: 1.0 } },
    }, { now: clock.now });
    expect(mgr.admit("acme")).toMatchObject({ allowed: true });
    mgr.record("acme", { promptTokens: 1000, completionTokens: 1000, costUsd: 1.5 });
    expect(mgr.admit("acme")).toMatchObject({ allowed: false, reason: "cost_budget_exceeded" });
  });

  it("exposes current usage including the unknown-cost flag", () => {
    const clock = fixedClock();
    const mgr = new TenantBudgetManager(TNS_POLICY, { now: clock.now });
    mgr.admit("acme");
    mgr.record("acme", { promptTokens: 100, completionTokens: 0, costUsd: "unknown" });
    const usage = mgr.usage("acme");
    expect(usage).toBeDefined();
    expect(usage?.requests).toBe(1);
    expect(usage?.promptTokens).toBe(100);
    expect(usage?.costUnknown).toBe(true);
    expect(usage?.limit.requests).toBe(10);
  });

  it("prunes stale tenant windows", () => {
    const clock = fixedClock();
    const mgr = new TenantBudgetManager({ tenants: { a: { requests: 1, windowMs: 1000 } } }, { now: clock.now });
    mgr.admit("a");
    expect(mgr.allUsage().length).toBe(1);
    clock.advance(2000);
    expect(mgr.prune()).toBe(1);
    expect(mgr.allUsage().length).toBe(0);
  });

  it("is safe under interleaved concurrent (synchronous) admits", () => {
    const mgr = new TenantBudgetManager({ tenants: { a: { requests: 50, windowMs: 10_000, tokenBudget: 100_000 } } });
    let allowed = 0;
    for (let i = 0; i < 200; i++) {
      if (mgr.admit("a").allowed) allowed += 1;
    }
    expect(allowed).toBe(50);
  });

  it("parses a JSON policy and rejects malformed input", () => {
    const good = parseBudgetPolicy({
      tenants: { a: { requests: 5, windowMs: 1000, tokenBudget: 10, usdBudget: 0.01 } },
      unknownTenant: "deny",
    });
    expect(good?.tenants.a.tokenBudget).toBe(10);
    expect(parseBudgetPolicy(null)).toBeUndefined();
    expect(parseBudgetPolicy({ tenants: { a: { requests: -1, windowMs: 1000 } } })).toBeUndefined();
    expect(parseBudgetPolicy({ tenants: "nope" })).toBeUndefined();
    // "allow" without a default limit is malformed (would be unbounded).
    expect(parseBudgetPolicy({ tenants: {}, unknownTenant: "allow" })).toBeUndefined();
  });
});

describe("estimateUsdCost", () => {
  it("computes cost from the price table", () => {
    const cost = estimateUsdCost(DEFAULT_MODEL_PRICES, "gpt-4o-mini", 1_000_000, 1_000_000);
    expect(cost).toBeCloseTo(0.75, 6); // 0.15 + 0.60
  });

  it("returns unknown for an unknown model, never zero", () => {
    expect(estimateUsdCost(DEFAULT_MODEL_PRICES, "some-unknown-model", 100, 100)).toBe("unknown");
  });

  it("returns unknown when both token counts are unknown", () => {
    expect(estimateUsdCost(DEFAULT_MODEL_PRICES, "gpt-4o", "unknown", "unknown")).toBe("unknown");
  });

  it("parses a price table and rejects bad shapes", () => {
    expect(parseModelPriceTable({ m: { inputUsdPer1m: 1, outputUsdPer1m: 2 } })).toEqual({
      m: { inputUsdPer1m: 1, outputUsdPer1m: 2 },
    });
    expect(parseModelPriceTable({ m: { inputUsdPer1m: -1, outputUsdPer1m: 2 } })).toBeUndefined();
    expect(parseModelPriceTable("nope")).toBeUndefined();
  });
});

describe("UsageLedger", () => {
  it("records a hash-chained entry per request through an injectable sink", () => {
    const sink = new MemoryUsageSink();
    const now = new Date("2026-01-01T00:00:00Z");
    const ledger = new UsageLedger({ sink, now: () => now });
    const first = ledger.record({
      requestId: "abc", tenant: "acme", provider: "anthropic", model: "claude-3-5-haiku-latest",
      promptTokens: 10, completionTokens: 5, costUsd: 0.001, latencyMs: 120, status: 200,
    });
    expect(first.index).toBe(1);
    expect(first.prevHash).toBe(USAGE_GENESIS_HASH);
    expect(first.hash).toMatch(/^[a-f0-9]{64}$/);
    const second = ledger.record({
      requestId: "def", tenant: "acme", provider: "anthropic", model: "claude-3-5-haiku-latest",
      promptTokens: 4, completionTokens: 4, costUsd: "unknown", latencyMs: 80, status: 200,
    });
    expect(second.index).toBe(2);
    expect(second.prevHash).toBe(first.hash);
    expect(sink.count()).toBe(2);
  });

  it("records unknown model cost as unknown, never zero", () => {
    const sink = new MemoryUsageSink();
    const ledger = new UsageLedger({ sink });
    const record = ledger.record({
      requestId: "x", tenant: "acme", provider: "openai", model: "mystery-model",
      promptTokens: 10, completionTokens: 10, costUsd: "unknown", latencyMs: 1, status: 200,
    });
    expect(record.costUsd).toBe("unknown");
    // A direct cost estimate for the model also never guesses zero.
    expect(estimateUsdCost(DEFAULT_MODEL_PRICES, "mystery-model", 10, 10)).toBe("unknown");
  });

  it("verifies the hash chain of a single-file ledger", () => {
    const dir = makeTempDir();
    const file = path.join(dir, "usage.jsonl");
    const sink = new JsonlUsageSink({ filePath: file, maxBytes: 10_000_000 });
    const ledger = new UsageLedger({ sink, now: () => new Date("2026-01-01T00:00:00Z") });
    for (let i = 0; i < 40; i++) {
      ledger.record({
        requestId: `id-${i}`, tenant: "acme", provider: "openai", model: "gpt-4o-mini",
        promptTokens: 10, completionTokens: 10, costUsd: 0.01, latencyMs: 5, status: 200,
      });
    }
    const verification = verifyUsageLedger(file);
    expect(verification.valid).toBe(true);
    expect(verification.entriesVerified).toBe(40);
    expect(sink.count()).toBe(40);
  });

  it("rotates to bounded files once the byte cap is reached", () => {
    const dir = makeTempDir();
    const file = path.join(dir, "usage.jsonl");
    const sink = new JsonlUsageSink({ filePath: file, maxBytes: 400 });
    const ledger = new UsageLedger({ sink, now: () => new Date("2026-01-01T00:00:00Z") });
    for (let i = 0; i < 40; i++) {
      ledger.record({
        requestId: `id-${i}`, tenant: "acme", provider: "openai", model: "gpt-4o-mini",
        promptTokens: 10, completionTokens: 10, costUsd: 0.01, latencyMs: 5, status: 200,
      });
    }
    // Every live record was counted, the current file verifies, and rotated
    // files exist (and each verifies independently).
    expect(sink.count()).toBe(40);
    expect(verifyUsageLedger(file).valid).toBe(true);
    const rotated = fs.readdirSync(dir).filter((name) => name.startsWith("usage.jsonl."));
    expect(rotated.length).toBeGreaterThan(0);
    for (const name of rotated) {
      expect(verifyUsageLedger(path.join(dir, name)).valid).toBe(true);
    }
  });

  it("detects a tampered hash chain", () => {
    const dir = makeTempDir();
    const file = path.join(dir, "usage.jsonl");
    const sink = new JsonlUsageSink({ filePath: file, maxBytes: 10_000_000 });
    const ledger = new UsageLedger({ sink, now: () => new Date("2026-01-01T00:00:00Z") });
    ledger.record({
      requestId: "a", tenant: "acme", provider: "openai", model: "gpt-4o", promptTokens: 1,
      completionTokens: 1, costUsd: 0, latencyMs: 1, status: 200,
    });
    const original = fs.readFileSync(file, "utf8");
    const tampered = original.replace('"status":200', '"status":500');
    fs.writeFileSync(file, tampered);
    expect(verifyUsageLedger(file).valid).toBe(false);
  });

  it("recomputes hashes deterministically", () => {
    const record = {
      timestamp: "2026-01-01T00:00:00.000Z", requestId: "a", tenant: "acme", provider: "openai",
      model: "gpt-4o", promptTokens: 1, completionTokens: 1, costUsd: 0, latencyMs: 1, status: 200,
      index: 1, prevHash: USAGE_GENESIS_HASH, hash: "",
    } as const;
    const hash = computeUsageHash(record);
    expect(hash).toBe(computeUsageHash(record));
    expect(hash).toMatch(/^[a-f0-9]{64}$/);
  });

  it("strips control characters from tenant/provider/model fields", () => {
    const sink = new MemoryUsageSink();
    const ledger = new UsageLedger({ sink });
    const record = ledger.record({
      requestId: "a", tenant: "ac\r\nme", provider: "open\nai", model: "gpt-4o\r",
      promptTokens: 1, completionTokens: 1, costUsd: 0, latencyMs: 1, status: 200,
    });
    expect(record.tenant).not.toMatch(/[\r\n]/);
    expect(record.provider).toBe("openai");
    expect(record.model).toBe("gpt-4o");
  });
});

describe("MetricsRegistry", () => {
  it("renders Prometheus counters and histograms", () => {
    const registry = new MetricsRegistry();
    registry.observeRequest({ tenant: "acme", provider: "openai", model: "gpt-4o", status: 200 });
    registry.observeRequest({ tenant: "acme", provider: "openai", model: "gpt-4o", status: 429, errorClass: "rate_limited" });
    registry.observeLatency(0.25, { tenant: "acme", model: "gpt-4o" });
    registry.observeTokens(500, { tenant: "acme", model: "gpt-4o" });
    registry.observeCost(0.05, { tenant: "acme", model: "gpt-4o" });
    const text = registry.renderPrometheus();
    expect(text).toContain("# TYPE dirgha_gateway_requests_total counter");
    expect(text).toContain('dirgha_gateway_requests_total{model="gpt-4o",provider="openai",status="2xx",tenant="acme"} 1');
    expect(text).toContain("# TYPE dirgha_gateway_request_duration_seconds histogram");
    expect(text).toContain('_bucket{');
    expect(text).toContain('le="+Inf"');
  });

  it("scrapes credential-shaped label values", () => {
    const registry = new MetricsRegistry();
    registry.observeRequest({ tenant: "acme", provider: "openai", model: "sk-ant-secret-123456", status: 200 });
    const text = registry.renderPrometheus();
    expect(text).not.toContain("sk-ant-secret-123456");
    expect(text).toContain("[REDACTED]");
  });

  it("never carries prompts or headers in label names/values", () => {
    const registry = new MetricsRegistry();
    registry.observeRequest({ tenant: "acme", provider: "openai", model: "gpt-4o", status: 200 });
    const text = registry.renderPrometheus();
    expect(text).not.toMatch(/prompt|authorization|api[_-]?key|bearer/i);
  });

  it("classifies status codes into classes", () => {
    expect(statusClass(200)).toBe("2xx");
    expect(statusClass(404)).toBe("4xx");
    expect(statusClass(503)).toBe("5xx");
    expect(statusClass(302)).toBe("unknown");
  });
});

describe("trace", () => {
  it("mints unique, lowercase-hex request ids", () => {
    const a = newRequestId();
    const b = newRequestId();
    expect(a).toMatch(/^[a-f0-9]{32}$/);
    expect(b).toMatch(/^[a-f0-9]{32}$/);
    expect(a).not.toBe(b);
  });

  it("honours a well-formed caller id and rejects hostile ones", () => {
    expect(readRequestId({ "x-request-id": "ABC123" })).toBe("abc123");
    expect(readRequestId({ "x-trace-id": "abcdef" })).toBe("abcdef");
    expect(readRequestId({ "x-request-id": "not-hex!!" })).toBeUndefined();
    expect(readRequestId({ "x-request-id": "a".repeat(200) })).toBeUndefined();
    expect(resolveRequestId({})).toMatch(/^[a-f0-9]{32}$/);
  });
});

describe("instrumentation + env parsing", () => {
  it("records a completed request across metrics, budget and ledger", () => {
    const dir = makeTempDir();
    const clock = fixedClock();
    const instrumentation = createGatewayInstrumentation({
      budgets: { tenants: { acme: { requests: 100, windowMs: 60_000, tokenBudget: 1000, usdBudget: 100 } } },
      ledgerFile: path.join(dir, "usage.jsonl"),
      now: clock.now,
    });
    instrumentation.budgets?.admit("acme");
    recordCompletedRequest(instrumentation, {
      requestId: "r1", tenant: "acme", provider: "openai", model: "gpt-4o-mini",
      promptTokens: 100, completionTokens: 100, latencyMs: 250, status: 200,
    });
    expect(instrumentation.ledger?.count()).toBe(1);
    expect(instrumentation.budgets?.usage("acme")?.promptTokens).toBe(100);
    expect(instrumentation.metrics.renderPrometheus()).toContain("dirgha_gateway_requests_total");
  });

  it("never records an unknown model cost as zero", () => {
    const dir = makeTempDir();
    const instrumentation = createGatewayInstrumentation({
      budgets: { tenants: { acme: { requests: 100, windowMs: 60_000, usdBudget: 100 } } },
      ledgerFile: path.join(dir, "usage.jsonl"),
    });
    instrumentation.budgets?.admit("acme");
    recordCompletedRequest(instrumentation, {
      requestId: "r2", tenant: "acme", provider: "openai", model: "unknown-model",
      promptTokens: 10, completionTokens: 10, latencyMs: 5, status: 200,
    });
    const usage = instrumentation.budgets?.usage("acme");
    expect(usage?.costUnknown).toBe(true);
    expect(usage?.costUsd).toBe(0);
  });

  it("parses budget policy and price table from env", () => {
    const policy = budgetPolicyFromEnv({ [process.env["DIRGHA_TENANT_BUDGETS"] ? "DIRGHA_TENANT_BUDGETS" : "DIRGHA_TENANT_BUDGETS"]: JSON.stringify({ tenants: { a: { requests: 1, windowMs: 1000 } } }) });
    expect(policy?.tenants.a.requests).toBe(1);
    expect(() => budgetPolicyFromEnv({ DIRGHA_TENANT_BUDGETS: "{" })).toThrow(/not valid JSON/);
    const table = priceTableFromEnv({ DIRGHA_MODEL_PRICES: JSON.stringify({ m: { inputUsdPer1m: 1, outputUsdPer1m: 2 } }) });
    expect(table?.m.inputUsdPer1m).toBe(1);
    expect(priceTableFromEnv({})).toBeUndefined();
  });
});