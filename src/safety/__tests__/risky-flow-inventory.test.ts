/**
 * Risky-flow inventory gate: every risky entry point is classified, and the
 * checked-in inventory lists every risky path this tree resolves.
 */

import { describe, expect, it } from "vitest";
import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const JSON_PATH = join(REPO_ROOT, "docs/validation/risky-flows.json");
const MD_PATH = join(REPO_ROOT, "docs/validation/RISKY_FLOWS.md");
const SCRIPT_PATH = join(REPO_ROOT, "scripts/risky-flow-inventory.mjs");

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
  it("lists every risky path in this tree and stays classified", () => {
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

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "risky-flow-gate-"));
  mkdirSync(join(root, "scripts"), { recursive: true });
  mkdirSync(join(root, "src/safety"), { recursive: true });
  mkdirSync(join(root, "src/tools"), { recursive: true });
  copyFileSync(SCRIPT_PATH, join(root, "scripts/risky-flow-inventory.mjs"));
  writeFileSync(
    join(root, "src/safety/risky-flows.json"),
    JSON.stringify({
      schema: "dirgha.risky-flows.registry.v1",
      roots: [
        {
          dir: "src/tools",
          defaultCategory: "exec",
          defaultReason: "Agent tool behind the per-call approval gate; the sandbox policy bounds its effects.",
        },
      ],
      riskIndicators: "writeFile|provision\\(",
      criticalIndicators: { spend: "provision\\(" },
      entries: [],
      criticalExemptions: [],
    }),
  );
  writeFileSync(join(root, "src/tools/reader.ts"), "export const read = () => 1;\n");
  expect(gate(root).status).toBe(0);
  return root;
}

function gate(root: string, ...args: string[]) {
  return spawnSync("node", ["scripts/risky-flow-inventory.mjs", ...args], { cwd: root, encoding: "utf8" });
}

const generate = (root: string) => expect(gate(root).status).toBe(0);
const check = (root: string) => gate(root, "--check");

describe("risky-flow inventory set inclusion", () => {
  it("stays green when a scanned file is added or edited but no risky path appears", () => {
    const root = fixture();
    try {
      writeFileSync(join(root, "src/tools/pure.ts"), "export const add = (a: number, b: number) => a + b;\n");
      const edited = check(root);
      expect(edited.status).toBe(0);
      expect(edited.stdout).toContain("risky-flow inventory: ok");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("fails when the tree holds a risky path the inventory does not list", () => {
    const root = fixture();
    try {
      writeFileSync(join(root, "src/tools/writer.ts"), 'import { writeFile } from "node:fs";\nexport const w = () => writeFile("x", "y", () => {});\n');
      const stale = check(root);
      expect(stale.status).toBe(1);
      expect(stale.stderr).toContain("src/tools/writer.ts: risky path in the tree is not listed");
      generate(root);
      expect(check(root).status).toBe(0);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("still fails hard when a critical path has no registry entry", () => {
    const root = fixture();
    try {
      writeFileSync(join(root, "src/tools/payer.ts"), "export const pay = () => provision();\n");
      const broken = check(root);
      expect(broken.status).toBe(2);
      expect(broken.stderr).toContain("src/tools/payer.ts: matches critical spend but has no exact registry entry");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("tolerates a listed flow that is no longer risky in the tree", () => {
    const root = fixture();
    try {
      writeFileSync(join(root, "src/tools/writer.ts"), 'export const w = () => writeFile("x");\n');
      generate(root);
      rmSync(join(root, "src/tools/writer.ts"));
      const pruned = check(root);
      expect(pruned.status).toBe(0);
      expect(pruned.stderr).toContain("no longer risky in the tree");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
