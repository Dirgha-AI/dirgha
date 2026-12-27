import { describe, expect, it } from "vitest";

import { LOCAL_MODEL_CATALOG, type LocalModelSpec } from "./catalog";
import {
  fitLabel,
  fitLevel,
  formatHardwareSummary,
  formatModelSize,
  formatRamGb,
  memoryBudget,
  modelSizeMb,
  recommendLocalModel,
} from "./recommend";
import type { HardwareInfo } from "./types";

function hardware(overrides: Partial<HardwareInfo> = {}): HardwareInfo {
  return {
    platform: "linux",
    arch: "x86_64",
    cpuCores: 8,
    totalRamMb: 16384,
    availableRamMb: 8192,
    gpuName: null,
    vramMb: null,
    unifiedMemory: false,
    ...overrides,
  };
}

const spec = (id: string): LocalModelSpec =>
  LOCAL_MODEL_CATALOG.find((entry) => entry.id === id)!;

describe("memoryBudget", () => {
  it("keeps 30% of RAM for the OS, app and KV cache on CPU-only machines", () => {
    expect(memoryBudget(hardware({ totalRamMb: 16384 }))).toEqual({
      budgetMb: Math.round(16384 * 0.7),
      basis: "ram",
    });
  });

  it("uses 75% of unified memory on Apple Silicon", () => {
    expect(
      memoryBudget(hardware({ totalRamMb: 32768, unifiedMemory: true })),
    ).toEqual({ budgetMb: 24576, basis: "unified" });
  });

  it("uses VRAM when a discrete GPU has more room than RAM", () => {
    expect(
      memoryBudget(hardware({ totalRamMb: 8192, vramMb: 16384 })),
    ).toEqual({ budgetMb: Math.round(16384 * 0.85), basis: "vram" });
  });

  it("ignores GPUs with less than 4 GB VRAM", () => {
    expect(
      memoryBudget(hardware({ totalRamMb: 16384, vramMb: 2048 })).basis,
    ).toBe("ram");
  });
});

describe("fitLevel", () => {
  it("marks a model too large below its RAM floor", () => {
    expect(fitLevel(spec("qwen2.5-coder:7b"), hardware({ totalRamMb: 8192 }))).toBe(
      "too-large",
    );
  });

  it("marks a model comfortable when RAM meets the recommendation", () => {
    expect(fitLevel(spec("qwen2.5-coder:7b"), hardware({ totalRamMb: 16384 }))).toBe(
      "comfortable",
    );
  });

  it("marks a model fits when it fits the budget but not the comfortable share", () => {
    expect(fitLevel(spec("qwen2.5:14b"), hardware({ totalRamMb: 16384 }))).toBe(
      "fits",
    );
  });

  it("marks a model tight when it only just fits the budget", () => {
    const big = spec("llama3.3:70b");
    expect(
      fitLevel(big, hardware({ totalRamMb: 65536, cpuCores: 16 })),
    ).toBe("tight");
  });

  it("marks a model too large when its download exceeds the budget", () => {
    const big = spec("llama3.3:70b");
    expect(fitLevel(big, hardware({ totalRamMb: 49152 }))).toBe("too-large");
  });
});

describe("recommendLocalModel", () => {
  it("recommends the smallest model on an 8 GB laptop", () => {
    const result = recommendLocalModel(hardware({ totalRamMb: 8192, cpuCores: 4 }));
    expect(result.primary?.id).toBe("llama3.2:3b");
    expect(result.alternatives.map((entry) => entry.id)).toEqual(["llama3.2:3b"]);
  });

  it("recommends the 7B coder model on a 16 GB machine", () => {
    const result = recommendLocalModel(hardware({ totalRamMb: 16384 }));
    expect(result.primary?.id).toBe("qwen2.5-coder:7b");
    expect(result.alternatives.map((entry) => entry.id)).toEqual([
      "qwen2.5-coder:7b",
      "deepseek-coder:6.7b",
      "llama3.2:3b",
      "qwen2.5:14b",
    ]);
    expect(result.reason).toContain("16 GB RAM");
  });

  it("recommends the 14B model on a 32 GB machine", () => {
    const result = recommendLocalModel(hardware({ totalRamMb: 32768 }));
    expect(result.primary?.id).toBe("qwen2.5:14b");
  });

  it("keeps the comfortable 14B default on a 64 GB machine and offers the 70B as a tight alternative", () => {
    const result = recommendLocalModel(hardware({ totalRamMb: 65536, cpuCores: 16 }));
    expect(result.primary?.id).toBe("qwen2.5:14b");
    expect(result.alternatives.map((entry) => entry.id)).toContain("llama3.3:70b");
    expect(fitLevel(spec("llama3.3:70b"), hardware({ totalRamMb: 65536, cpuCores: 16 }))).toBe("tight");
  });

  it("recommends the 70B model on a 128 GB unified-memory workstation", () => {
    const result = recommendLocalModel(
      hardware({ totalRamMb: 131072, unifiedMemory: true, gpuName: "Apple Silicon GPU (unified memory)" }),
    );
    expect(result.primary?.id).toBe("llama3.3:70b");
  });

  it("returns no primary when nothing fits", () => {
    const result = recommendLocalModel(hardware({ totalRamMb: 4096 }));
    expect(result.primary).toBeNull();
    expect(result.alternatives).toEqual([]);
    expect(result.reason).toContain("4 GB RAM");
    expect(result.reason).toContain("8 GB");
  });

  it("orders alternatives comfortable first, then by tier, and keeps only fitting models", () => {
    const machine = hardware({ totalRamMb: 16384 });
    const result = recommendLocalModel(machine);
    const levels = result.alternatives.map((entry) => fitLevel(entry, machine));
    expect(levels).toEqual(["comfortable", "comfortable", "comfortable", "fits"]);
    expect(result.alternatives.every((entry) => fitLevel(entry, machine) !== "too-large")).toBe(true);
  });
});

describe("formatting", () => {
  it("formats RAM, model size and the hardware summary", () => {
    expect(formatRamGb(16384)).toBe("16");
    expect(formatRamGb(8192)).toBe("8");
    expect(formatRamGb(12288)).toBe("12");
    expect(formatRamGb(0)).toBe("0");
    expect(formatModelSize(spec("qwen2.5-coder:7b"))).toBe("4.7 GB");
    expect(formatHardwareSummary(hardware({ totalRamMb: 16384, cpuCores: 8 }))).toBe(
      "16 GB RAM · 8 cores · no GPU detected",
    );
    expect(
      formatHardwareSummary(
        hardware({ totalRamMb: 32768, cpuCores: 16, gpuName: "NVIDIA GeForce RTX 4090", vramMb: 24576 }),
      ),
    ).toBe("32 GB RAM · 16 cores · NVIDIA GeForce RTX 4090 24 GB");
  });

  it("labels fit levels", () => {
    expect(fitLabel("comfortable")).toBe("Fits comfortably");
    expect(fitLabel("fits")).toBe("Fits");
    expect(fitLabel("tight")).toBe("Tight fit");
    expect(fitLabel("too-large")).toBe("Too large");
  });

  it("converts GB to MB for budget checks", () => {
    expect(modelSizeMb(spec("llama3.2:3b"))).toBe(2048);
  });
});
