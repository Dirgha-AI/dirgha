/**
 * Hardware check and default-model recommendation.
 *
 * One rule, stated plainly so the UI can explain it: a model fits when its
 * download size stays inside the usable memory budget — 70% of total RAM on a
 * CPU-only machine (the rest is the OS, the desktop app and the KV cache), or
 * 85% of VRAM when a discrete GPU has more room than RAM. The recommendation
 * is the strongest model that fits; the alternatives are every model that fits,
 * strongest first, so a failed download can fall back to a smaller one without
 * re-deriving anything.
 */

import {
  LOCAL_MODEL_CATALOG,
  tierRank,
  type LocalModelSpec,
} from "./catalog";
import type { HardwareInfo } from "./types";

export type FitLevel = "comfortable" | "fits" | "tight" | "too-large";

export interface MemoryBudget {
  budgetMb: number;
  basis: "ram" | "vram" | "unified";
}

export interface LocalModelRecommendation {
  primary: LocalModelSpec | null;
  alternatives: LocalModelSpec[];
  budget: MemoryBudget;
  reason: string;
}

const RAM_SHARE = 0.7;
const UNIFIED_SHARE = 0.75;
const VRAM_SHARE = 0.85;

export function modelSizeMb(spec: LocalModelSpec): number {
  return Math.round(spec.sizeGb * 1024);
}

export function memoryBudget(hardware: HardwareInfo): MemoryBudget {
  const ramMb = Math.max(0, hardware.totalRamMb);
  if (hardware.unifiedMemory) {
    return { budgetMb: Math.round(ramMb * UNIFIED_SHARE), basis: "unified" };
  }
  const ramBudget = Math.round(ramMb * RAM_SHARE);
  const vramMb = hardware.vramMb ?? 0;
  if (vramMb >= 4096) {
    const vramBudget = Math.round(vramMb * VRAM_SHARE);
    if (vramBudget > ramBudget) {
      return { budgetMb: vramBudget, basis: "vram" };
    }
  }
  return { budgetMb: ramBudget, basis: "ram" };
}

export function fitLevel(
  spec: LocalModelSpec,
  hardware: HardwareInfo,
): FitLevel {
  const sizeMb = modelSizeMb(spec);
  const { budgetMb } = memoryBudget(hardware);
  if (hardware.totalRamMb < spec.minRamMb) return "too-large";
  if (sizeMb > budgetMb) return "too-large";
  if (
    hardware.totalRamMb >= spec.recommendedRamMb &&
    sizeMb <= budgetMb * 0.8
  ) {
    return "comfortable";
  }
  if (sizeMb <= budgetMb * 0.9) return "fits";
  return "tight";
}

const FIT_RANK: Record<FitLevel, number> = {
  comfortable: 0,
  fits: 1,
  tight: 2,
  "too-large": 3,
};

export function recommendLocalModel(
  hardware: HardwareInfo,
  catalog: readonly LocalModelSpec[] = LOCAL_MODEL_CATALOG,
): LocalModelRecommendation {
  const budget = memoryBudget(hardware);
  const fitting = catalog
    .filter((spec) => fitLevel(spec, hardware) !== "too-large")
    .sort(
      (left, right) =>
        FIT_RANK[fitLevel(left, hardware)] - FIT_RANK[fitLevel(right, hardware)] ||
        tierRank(right.tier) - tierRank(left.tier) ||
        Number(right.preferred) - Number(left.preferred) ||
        modelSizeMb(left) - modelSizeMb(right),
    );
  const primary = fitting[0] ?? null;
  if (!primary) {
    const smallest = [...catalog].sort(
      (left, right) => modelSizeMb(left) - modelSizeMb(right),
    )[0];
    return {
      primary: null,
      alternatives: [],
      budget,
      reason: smallest
        ? `This computer has ${formatRamGb(hardware.totalRamMb)} GB RAM; the smallest local model needs ${formatRamGb(smallest.minRamMb)} GB.`
        : "No local model fits this computer.",
    };
  }
  const level = fitLevel(primary, hardware);
  const reason =
    level === "comfortable"
      ? `Fits in ${formatRamGb(hardware.totalRamMb)} GB RAM with room to spare.`
      : level === "fits"
        ? `Fits in ${formatRamGb(hardware.totalRamMb)} GB RAM.`
        : `Tight fit in ${formatRamGb(hardware.totalRamMb)} GB RAM — expect slower responses.`;
  return { primary, alternatives: fitting, budget, reason };
}

export function formatRamGb(mb: number): string {
  if (!Number.isFinite(mb) || mb <= 0) return "0";
  const gb = mb / 1024;
  return gb >= 10 ? String(Math.round(gb)) : gb.toFixed(1).replace(/\.0$/, "");
}

export function formatModelSize(spec: LocalModelSpec): string {
  return `${spec.sizeGb.toFixed(1)} GB`;
}

export function formatHardwareSummary(hardware: HardwareInfo): string {
  const parts: string[] = [];
  if (hardware.totalRamMb > 0) {
    parts.push(`${formatRamGb(hardware.totalRamMb)} GB RAM`);
  }
  if (hardware.cpuCores > 0) {
    parts.push(`${hardware.cpuCores} cores`);
  }
  if (hardware.gpuName) {
    parts.push(
      hardware.vramMb
        ? `${hardware.gpuName} ${formatRamGb(hardware.vramMb)} GB`
        : hardware.gpuName,
    );
  } else {
    parts.push("no GPU detected");
  }
  return parts.join(" · ");
}

export function fitLabel(level: FitLevel): string {
  switch (level) {
    case "comfortable":
      return "Fits comfortably";
    case "fits":
      return "Fits";
    case "tight":
      return "Tight fit";
    default:
      return "Too large";
  }
}
