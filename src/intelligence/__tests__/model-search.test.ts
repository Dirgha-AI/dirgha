import { describe, expect, it } from "vitest";
import {
  bestFieldMatch,
  filterModels,
  formatAmbiguousModelError,
  formatModelPrice,
  matchText,
  resolveModelSelection,
  type ModelChoice,
} from "../model-search.js";

function model(overrides: Partial<ModelChoice> & { id: string }): ModelChoice {
  return {
    provider: "openrouter",
    inputPerM: 1,
    outputPerM: 2,
    free: false,
    ...overrides,
  };
}

const MODELS: ModelChoice[] = [
  model({ id: "claude-opus-4-7", provider: "anthropic", label: "Claude Opus 4.7", inputPerM: 15, outputPerM: 75 }),
  model({ id: "claude-sonnet-4-6", provider: "anthropic", label: "Claude Sonnet 4.6", inputPerM: 3, outputPerM: 15 }),
  model({ id: "claude-haiku-4-5", provider: "anthropic", label: "Claude Haiku 4.5", inputPerM: 0.8, outputPerM: 4 }),
  model({ id: "moonshotai/kimi-k2.6", provider: "nvidia", label: "Kimi K2.6", inputPerM: 0.6, outputPerM: 2.5 }),
  model({ id: "moonshotai/kimi-k2-thinking", provider: "nvidia", label: "Kimi K2 Thinking", inputPerM: 0.6, outputPerM: 2.5 }),
  model({ id: "deepseek-ai/deepseek-v4-pro", provider: "nvidia", label: "DeepSeek V4 Pro", inputPerM: 0.5, outputPerM: 2 }),
  model({ id: "deepseek-ai/deepseek-v4-flash", provider: "nvidia", label: "DeepSeek V4 Flash", inputPerM: 0.15, outputPerM: 0.6 }),
  model({ id: "inclusionai/ring-2.6-1t:free", provider: "openrouter", label: "Ring 2.6 1T", inputPerM: 0, outputPerM: 0, free: true }),
  model({ id: "google/gemini-3.1-pro-preview", provider: "gemini", label: "Gemini 3.1 Pro", inputPerM: 1.25, outputPerM: 10 }),
];

describe("matchText", () => {
  it("classifies exact, prefix, substring and subsequence matches", () => {
    expect(matchText("kimi", "Kimi")?.tier).toBe("exact");
    expect(matchText("kim", "kimi-k2.6")?.tier).toBe("prefix");
    expect(matchText("k2", "kimi-k2.6")?.tier).toBe("substring");
    expect(matchText("dsv4p", "deepseek-ai/deepseek-v4-pro")?.tier).toBe("subsequence");
  });

  it("is case-insensitive and returns null for misses or empty queries", () => {
    expect(matchText("CLAUDE", "claude-sonnet-4-6")?.tier).toBe("prefix");
    expect(matchText("zzz", "kimi-k2.6")).toBeNull();
    expect(matchText("", "kimi-k2.6")).toBeNull();
    expect(matchText("   ", "kimi-k2.6")).toBeNull();
  });

  it("returns match positions for highlighting", () => {
    expect(matchText("k2", "kimi-k2.6")?.positions).toEqual([5, 6]);
    const sub = matchText("dsv4p", "deepseek-ai/deepseek-v4-pro");
    expect(sub?.positions).toHaveLength(5);
    expect(sub?.positions).toEqual([...sub!.positions].sort((a, b) => a - b));
  });

  it("scores exact > prefix > substring > subsequence", () => {
    const exact = matchText("kimi", "kimi")!;
    const prefix = matchText("kimi", "kimi-k2.6")!;
    const substring = matchText("kimi", "moonshotai/kimi-k2.6")!;
    const subseq = matchText("kimi", "k-i-m-i-model")!;
    expect(exact.score).toBeGreaterThan(prefix.score);
    expect(prefix.score).toBeGreaterThan(substring.score);
    expect(substring.score).toBeGreaterThan(subseq.score);
  });
});

describe("bestFieldMatch", () => {
  it("matches on id, label and provider", () => {
    expect(bestFieldMatch("moonshotai", MODELS[3]!)?.field).toBe("id");
    expect(bestFieldMatch("Kimi K2", MODELS[3]!)?.field).toBe("label");
    expect(bestFieldMatch("nvidia", MODELS[3]!)?.field).toBe("provider");
  });

  it("prefers id over label over provider within the same tier", () => {
    const m = model({ id: "kimi-k2.6", provider: "moonshot", label: "Kimi K2.6" });
    expect(bestFieldMatch("kimi", m)?.field).toBe("id");
    const labelOnly = model({ id: "moonshotai/k2.6", provider: "nvidia", label: "Kimi K2.6" });
    expect(bestFieldMatch("kimi", labelOnly)?.field).toBe("label");
  });

  it("ranks a prefix on the label above a substring on the id", () => {
    const m = model({ id: "moonshotai/kimi-k2.6", provider: "nvidia", label: "Kimi K2.6" });
    expect(bestFieldMatch("kimi", m)?.tier).toBe("prefix");
    expect(bestFieldMatch("kimi", m)?.field).toBe("label");
  });
});

describe("filterModels", () => {
  it("returns every model in base order when the query is empty", () => {
    const rows = filterModels(MODELS, "");
    expect(rows).toHaveLength(MODELS.length);
    expect(rows.map((r) => r.model.id)).toEqual(MODELS.map((m) => m.id));
    expect(rows.every((r) => r.tier === "empty")).toBe(true);
  });

  it("sorts the default model first, then recent models, then the rest", () => {
    const rows = filterModels(MODELS, "", {
      defaultModel: "claude-sonnet-4-6",
      recentModels: ["moonshotai/kimi-k2.6", "deepseek-ai/deepseek-v4-flash"],
    });
    expect(rows.slice(0, 3).map((r) => r.model.id)).toEqual([
      "claude-sonnet-4-6",
      "moonshotai/kimi-k2.6",
      "deepseek-ai/deepseek-v4-flash",
    ]);
    expect(rows[0]!.isDefault).toBe(true);
    expect(rows[1]!.isRecent).toBe(true);
    expect(rows[2]!.isRecent).toBe(true);
    expect(rows[3]!.isDefault).toBe(false);
    expect(rows[3]!.isRecent).toBe(false);
    // The rest keep catalogue order.
    expect(rows.slice(3).map((r) => r.model.id)).toEqual(
      MODELS.map((m) => m.id).filter(
        (id) =>
          id !== "claude-sonnet-4-6" &&
          id !== "moonshotai/kimi-k2.6" &&
          id !== "deepseek-ai/deepseek-v4-flash",
      ),
    );
  });

  it("ranks exact > prefix > substring > subsequence", () => {
    const models = [
      model({ id: "x-kimi-x" }), // substring
      model({ id: "kimi" }), // exact
      model({ id: "kimi-k2.6" }), // prefix
      model({ id: "k-i-m-i" }), // subsequence
    ];
    const rows = filterModels(models, "kimi");
    expect(rows.map((r) => r.model.id)).toEqual([
      "kimi",
      "kimi-k2.6",
      "x-kimi-x",
      "k-i-m-i",
    ]);
    expect(rows.map((r) => r.tier)).toEqual([
      "exact",
      "prefix",
      "substring",
      "subsequence",
    ]);
  });

  it("matches provider and display label", () => {
    const byProvider = filterModels(MODELS, "nvidia");
    expect(byProvider).toHaveLength(4);
    expect(byProvider.every((r) => r.model.provider === "nvidia")).toBe(true);
    expect(byProvider.every((r) => r.field === "provider" && r.tier === "exact")).toBe(true);
    const byLabel = filterModels(MODELS, "Opus 4.7");
    expect(byLabel[0]!.model.id).toBe("claude-opus-4-7");
    expect(byLabel[0]!.field).toBe("label");
    const sonnet = filterModels(MODELS, "sonnet");
    expect(sonnet[0]!.model.id).toBe("claude-sonnet-4-6");
    expect(sonnet[0]!.field).toBe("id");
  });

  it("deduplicates models that share an id across providers", () => {
    const dupes = [
      model({ id: "moonshotai/kimi-k2.6", provider: "nvidia" }),
      model({ id: "moonshotai/kimi-k2.6", provider: "openrouter" }),
    ];
    expect(filterModels(dupes, "kimi")).toHaveLength(1);
    expect(filterModels(dupes, "")).toHaveLength(1);
  });

  it("returns an empty list when nothing matches", () => {
    expect(filterModels(MODELS, "zzzzz")).toEqual([]);
  });

  it("breaks ties deterministically by id", () => {
    const models = [
      model({ id: "b-model", provider: "p" }),
      model({ id: "a-model", provider: "p" }),
    ];
    expect(filterModels(models, "model").map((r) => r.model.id)).toEqual([
      "a-model",
      "b-model",
    ]);
  });
});

describe("resolveModelSelection", () => {
  it("resolves an exact id, case-insensitively", () => {
    expect(resolveModelSelection("claude-sonnet-4-6", MODELS)).toMatchObject({
      kind: "exact",
      id: "claude-sonnet-4-6",
    });
    expect(resolveModelSelection("CLAUDE-SONNET-4-6", MODELS)).toMatchObject({
      kind: "exact",
      id: "claude-sonnet-4-6",
    });
  });

  it("resolves aliases to their catalogue id", () => {
    expect(resolveModelSelection("sonnet", MODELS)).toMatchObject({
      kind: "exact",
      id: "claude-sonnet-4-6",
    });
    expect(resolveModelSelection("kimi", MODELS)).toMatchObject({
      kind: "exact",
      id: "moonshotai/kimi-k2.6",
    });
  });

  it("resolves a unique partial id", () => {
    expect(resolveModelSelection("deepseek-v4-flash", MODELS)).toMatchObject({
      kind: "unique",
      id: "deepseek-ai/deepseek-v4-flash",
    });
    expect(resolveModelSelection("dsv4p", MODELS)).toMatchObject({
      kind: "unique",
      id: "deepseek-ai/deepseek-v4-pro",
    });
  });

  it("collapses duplicate ids across providers into one unique match", () => {
    const dupes = [
      model({ id: "moonshotai/kimi-k2.6", provider: "nvidia" }),
      model({ id: "moonshotai/kimi-k2.6", provider: "openrouter" }),
    ];
    expect(resolveModelSelection("kimi-k2.6", dupes)).toMatchObject({
      kind: "unique",
      id: "moonshotai/kimi-k2.6",
    });
  });

  it("reports ambiguity with candidates when several models match", () => {
    const res = resolveModelSelection("claude", MODELS);
    expect(res.kind).toBe("ambiguous");
    if (res.kind !== "ambiguous") return;
    expect(res.total).toBe(3);
    expect(res.candidates.map((c) => c.id)).toEqual([
      "claude-opus-4-7",
      "claude-haiku-4-5",
      "claude-sonnet-4-6",
    ]);
  });

  it("prefers substring matches over subsequence-only matches", () => {
    const models = [
      model({ id: "kimi-k2.6" }),
      model({ id: "k-i-m-i" }),
    ];
    expect(resolveModelSelection("kimi", models)).toMatchObject({
      kind: "unique",
      id: "kimi-k2.6",
    });
  });

  it("returns none for an unknown query", () => {
    expect(resolveModelSelection("totally-unknown-xyz", MODELS)).toEqual({
      kind: "none",
      query: "totally-unknown-xyz",
    });
    expect(resolveModelSelection("   ", MODELS)).toEqual({ kind: "none", query: "" });
  });
});

describe("formatModelPrice", () => {
  it("formats free and paid prices per million tokens", () => {
    expect(formatModelPrice(0, 0)).toBe("free");
    expect(formatModelPrice(3, 15)).toBe("$3.00/$15.00");
    expect(formatModelPrice(0.005, 0.02)).toBe("<$0.01/$0.02");
    expect(formatModelPrice(0, 2)).toBe("$0/$2.00");
  });
});

describe("formatAmbiguousModelError", () => {
  it("lists candidates with provider and price", () => {
    const res = resolveModelSelection("claude", MODELS);
    if (res.kind !== "ambiguous") throw new Error("expected ambiguous");
    const text = formatAmbiguousModelError("claude", res.candidates, res.total);
    expect(text).toContain('Ambiguous model "claude"');
    expect(text).toContain("matches 3 models");
    expect(text).toContain("claude-sonnet-4-6");
    expect(text).toContain("anthropic");
    expect(text).toContain("$3.00/$15.00");
  });

  it("notes how many candidates were omitted", () => {
    const text = formatAmbiguousModelError("x", MODELS.slice(0, 2), 5);
    expect(text).toContain("matches 5 models");
    expect(text).toContain("… and 3 more");
  });
});
