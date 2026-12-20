/**
 * Risky-flow inventory gate: every risky entry point is classified, and the
 * checked-in JSON/MD table is exactly what the generator produces.
 */

import { describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const JSON_PATH = join(REPO_ROOT, "docs/validation/risky-flows.json");
const MD_PATH = join(REPO_ROOT, "docs/validation/RISKY_FLOWS.md");

interface InventoryFlow {
  id: string;
  file: string;
  riskCategories: string[];
  entryPoint: string;
  dryRun:
    | { mode: "supported"; flag?: string; guard: string; test: string }
    | { mode: "accepted-risk"; reason: string };
  classificationSource: string;
}

interface Inventory {
  schema: string;
  counts: {
    scannedFiles: number;
    riskyFlows: number;
    dryRunCovered: number;
    acceptedRisk: number;
    acceptedRiskFromDefaults: number;
    unclassified: number;
  };
  flows: InventoryFlow[];
}

describe("risky-flow inventory", () => {
  it("is up to date and fully classified", () => {
    const output = execFileSync("node", ["scripts/risky-flow-inventory.mjs", "--check"], {
      cwd: REPO_ROOT,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    expect(output).toContain("risky-flow inventory: ok");
  });

  it("marks every flow dry-run covered or accepted risk with a reason", () => {
    const inventory = JSON.parse(readFileSync(JSON_PATH, "utf8")) as Inventory;
    expect(inventory.schema).toBe("dirgha.risky-flows.inventory.v1");
    expect(inventory.counts.unclassified).toBe(0);
    expect(inventory.counts.riskyFlows).toBe(inventory.flows.length);
    expect(inventory.counts.dryRunCovered).toBeGreaterThanOrEqual(5);
    expect(inventory.flows.length).toBeGreaterThan(10);

    for (const flow of inventory.flows) {
      if (flow.dryRun.mode === "supported") {
        expect(flow.dryRun.guard.length).toBeGreaterThan(0);
        expect(existsSync(join(REPO_ROOT, flow.dryRun.test))).toBe(true);
      } else {
        expect(flow.dryRun.reason.length).toBeGreaterThanOrEqual(20);
      }
    }
  });

  it("covers the five top-risk flows explicitly", () => {
    const inventory = JSON.parse(readFileSync(JSON_PATH, "utf8")) as Inventory;
    const supported = new Set(
      inventory.flows
        .filter((flow) => flow.dryRun.mode === "supported")
        .map((flow) => flow.file),
    );
    for (const file of [
      "src/tools/gpu-compute.ts", // spend
      "src/state/mailbox.ts", // mail send
      "src/integrations/deploy-client.ts", // deploy
      "src/fleet/runner.ts", // fleet dispatch
      "src/fleet/apply-back.ts", // git commit/apply-back
    ]) {
      expect(supported, `${file} must be dry-run covered`).toContain(file);
    }
  });

  it("ships the generated markdown table", () => {
    const md = readFileSync(MD_PATH, "utf8");
    expect(md).toContain("# Risky-flow dry-run inventory");
    expect(md).toContain("## Dry-run covered");
    expect(md).toContain("## Accepted risk");
    expect(md).toContain("Unclassified: **0**");
  });
});
