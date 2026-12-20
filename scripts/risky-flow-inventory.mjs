#!/usr/bin/env node
/**
 * risky-flow-inventory.mjs — generate and gate the risky-flow dry-run inventory.
 *
 * Scans every TypeScript file under the registry's `roots`, flags files that
 * can mutate, spend, send, deploy, dispatch, commit or reach the network, and
 * resolves each to one of:
 *
 *   - an exact registry entry (`supported` dry-run or `accepted-risk`),
 *   - an exemption (with a reason), or
 *   - the root's documented default (accepted risk).
 *
 * Files matching `criticalIndicators` may NOT fall back to a root default or
 * an exemption alone: they need an exact entry, so a new spend/send/deploy/
 * git-write/dispatch path fails this gate until someone classifies it.
 *
 * Usage:
 *   node scripts/risky-flow-inventory.mjs           # write the JSON + MD
 *   node scripts/risky-flow-inventory.mjs --check   # fail if they are stale
 *
 * Exit codes: 0 ok, 1 stale output (--check), 2 classification error.
 */

import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const REGISTRY_PATH = "src/safety/risky-flows.json";
const OUT_JSON = "docs/validation/risky-flows.json";
const OUT_MD = "docs/validation/RISKY_FLOWS.md";

const PREFIX_BY_ROOT = [
  ["src/tools", "tool"],
  ["src/cli/subcommands", "cli"],
  ["src/fleet", "fleet"],
  ["src/gpu", "gpu"],
  ["src/integrations", "integration"],
  ["src/state", "state"],
  ["src/modules", "module"],
  ["src/providers", "provider"],
  ["src/subagents", "subagent"],
  ["src/daemon", "daemon"],
];

const toPosix = (p) => p.split(sep).join("/");

function readRegistry() {
  return JSON.parse(readFileSync(join(REPO_ROOT, REGISTRY_PATH), "utf8"));
}

function walk(dir, out = []) {
  const abs = join(REPO_ROOT, dir);
  if (!existsSync(abs)) return out;
  for (const name of readdirSync(abs).sort()) {
    const full = join(abs, name);
    const rel = toPosix(relative(REPO_ROOT, full));
    const info = statSync(full);
    if (info.isDirectory()) {
      if (name === "__tests__" || name === "node_modules") continue;
      walk(rel, out);
      continue;
    }
    if (!name.endsWith(".ts")) continue;
    if (name.endsWith(".test.ts") || name.endsWith(".d.ts")) continue;
    out.push(rel);
  }
  return out;
}

function prefixFor(file) {
  for (const [root, prefix] of PREFIX_BY_ROOT) {
    if (file === root || file.startsWith(`${root}/`)) return prefix;
  }
  return "flow";
}

function rowId(file) {
  const stem = basename(file, ".ts");
  return `${prefixFor(file)}:${stem}`;
}

function compile(pattern) {
  return new RegExp(pattern, "m");
}

function classify() {
  const registry = readRegistry();
  const risk = compile(registry.riskIndicators);
  const critical = Object.entries(registry.criticalIndicators).map(([category, pattern]) => [
    category,
    compile(pattern),
  ]);

  const entries = new Map();
  for (const entry of registry.entries) {
    if (entries.has(entry.file)) throw new Error(`duplicate registry entry for ${entry.file}`);
    entries.set(entry.file, entry);
  }
  const exemptions = new Map();
  for (const exemption of registry.criticalExemptions ?? []) {
    if (exemptions.has(exemption.file)) throw new Error(`duplicate exemption for ${exemption.file}`);
    exemptions.set(exemption.file, exemption);
  }

  const roots = registry.roots;
  const rootOf = (file) => {
    const match = roots
      .filter((r) => file === r.dir || file.startsWith(`${r.dir}/`))
      .sort((a, b) => b.dir.length - a.dir.length)[0];
    return match;
  };

  const errors = [];
  const flows = [];
  let scanned = 0;

  for (const file of roots.flatMap((root) => walk(root.dir)).sort()) {
    scanned += 1;
    const source = readFileSync(join(REPO_ROOT, file), "utf8");
    if (!risk.test(source)) continue;

    const criticalHits = critical.filter(([, pattern]) => pattern.test(source)).map(([c]) => c);
    const entry = entries.get(file);
    const exemption = exemptions.get(file);
    const root = rootOf(file);

    if (criticalHits.length > 0 && !entry && !exemption) {
      errors.push(
        `${file}: matches critical ${criticalHits.join("/")} but has no exact registry entry or exemption`,
      );
      continue;
    }

    let dryRun;
    let source_ = "registry-entry";
    if (entry) {
      dryRun = entry.dryRun;
    } else if (exemption) {
      source_ = "exemption";
      dryRun = { mode: "accepted-risk", reason: `Exempt: ${exemption.reason}` };
    } else if (root) {
      source_ = "root-default";
      dryRun = { mode: "accepted-risk", reason: root.defaultReason };
    } else {
      errors.push(`${file}: no registry entry, exemption or root default`);
      continue;
    }

    if (dryRun.mode === "supported") {
      if (dryRun.flag && !source.includes(dryRun.flag)) {
        errors.push(`${file}: claims a dry-run but '${dryRun.flag}' does not appear in the source`);
      }
      if (!dryRun.guard || !source.includes(dryRun.guard)) {
        errors.push(`${file}: claims a dry-run but guard '${dryRun.guard}' does not appear in the source`);
      }
      if (!dryRun.test || !existsSync(join(REPO_ROOT, dryRun.test))) {
        errors.push(`${file}: dry-run test '${dryRun.test}' does not exist`);
      }
    } else if (dryRun.mode === "accepted-risk") {
      if (!dryRun.reason || dryRun.reason.trim().length < 20) {
        errors.push(`${file}: accepted risk needs a real reason`);
      }
    } else {
      errors.push(`${file}: unknown dry-run mode '${dryRun.mode}'`);
    }

    flows.push({
      id: rowId(file),
      file,
      riskCategories:
        criticalHits.length > 0
          ? criticalHits.sort()
          : [entry?.category ?? root?.defaultCategory ?? "mutation"],
      entryPoint: entry?.entryPoint ?? `${basename(file)} module`,
      dryRun,
      classificationSource: source_,
    });
  }

  for (const file of entries.keys()) {
    if (!existPath(file)) errors.push(`registry entry points at a missing file: ${file}`);
  }

  return { registry, flows, errors, scanned };
}

function existPath(file) {
  return existsSync(join(REPO_ROOT, file));
}

function buildJson(result) {
  const supported = result.flows.filter((f) => f.dryRun.mode === "supported");
  const accepted = result.flows.filter((f) => f.dryRun.mode === "accepted-risk");
  return `${JSON.stringify(
    {
      schema: "dirgha.risky-flows.inventory.v1",
      generatedBy: "node scripts/risky-flow-inventory.mjs",
      registry: REGISTRY_PATH,
      roots: result.registry.roots.map((r) => r.dir),
      counts: {
        scannedFiles: result.scanned,
        riskyFlows: result.flows.length,
        dryRunCovered: supported.length,
        acceptedRisk: accepted.length,
        acceptedRiskFromDefaults: result.flows.filter((f) => f.classificationSource === "root-default").length,
        unclassified: 0,
      },
      flows: result.flows,
    },
    null,
    2,
  )}\n`;
}

function buildMd(result) {
  const supported = result.flows.filter((f) => f.dryRun.mode === "supported");
  const accepted = result.flows.filter((f) => f.dryRun.mode === "accepted-risk");
  const lines = [
    "# Risky-flow dry-run inventory",
    "",
    "> Generated by `node scripts/risky-flow-inventory.mjs`. Do not edit by hand.",
    "> Gate: `node scripts/risky-flow-inventory.mjs --check` (also run by vitest).",
    "",
    "Every file under the scanned roots that can mutate, spend, send, deploy,",
    "dispatch, commit or reach the network is listed with its classification.",
    "A flow is either **dry-run covered** (prints a plan, zero side effects) or",
    "**accepted risk** with a written reason. Files matching a critical",
    "indicator (spend/send/deploy/git-write/dispatch) need an exact entry.",
    "",
    `- Scanned files: **${result.scanned}**`,
    `- Risky flows: **${result.flows.length}**`,
    `- Dry-run covered: **${supported.length}**`,
    `- Accepted risk: **${accepted.length}** (${result.flows.filter((f) => f.classificationSource === "root-default").length} from documented root defaults)`,
    `- Unclassified: **0**`,
    "",
    "## Dry-run covered",
    "",
    "| ID | Entry point | Categories | Dry-run | Guard | Test |",
    "|---|---|---|---|---|---|",
    ...supported.map(
      (f) =>
        `| \`${f.id}\` | ${f.entryPoint} | ${f.riskCategories.join(", ")} | \`${f.dryRun.flag ?? "(plan at caller)"}\` | \`${f.dryRun.guard}\` | \`${f.dryRun.test}\` |`,
    ),
    "",
    "## Accepted risk",
    "",
    "| ID | Entry point | Categories | Reason | Source |",
    "|---|---|---|---|---|",
    ...accepted.map(
      (f) =>
        `| \`${f.id}\` | ${f.entryPoint} | ${f.riskCategories.join(", ")} | ${f.dryRun.reason.replace(/\|/g, "\\|")} | ${f.classificationSource} |`,
    ),
    "",
  ];
  return lines.join("\n");
}

function main(argv) {
  const check = argv.includes("--check");
  const result = classify();
  if (result.errors.length > 0) {
    console.error("risky-flow inventory: classification errors");
    for (const error of result.errors) console.error(`  - ${error}`);
    console.error(`\nFix ${REGISTRY_PATH} (entry, exemption or root default) and re-run.`);
    return 2;
  }

  const outputs = [
    [OUT_JSON, buildJson(result)],
    [OUT_MD, buildMd(result)],
  ];

  if (check) {
    let stale = false;
    for (const [file, content] of outputs) {
      const current = existsSync(join(REPO_ROOT, file)) ? readFileSync(join(REPO_ROOT, file), "utf8") : "";
      if (current !== content) {
        stale = true;
        console.error(`risky-flow inventory: ${file} is stale`);
      }
    }
    if (stale) {
      console.error("Run: node scripts/risky-flow-inventory.mjs");
      return 1;
    }
    console.log(
      `risky-flow inventory: ok (${result.flows.length} risky flows, ${result.flows.filter((f) => f.dryRun.mode === "supported").length} dry-run covered)`,
    );
    return 0;
  }

  for (const [file, content] of outputs) {
    const abs = join(REPO_ROOT, file);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content, "utf8");
  }
  console.log(
    `risky-flow inventory: wrote ${OUT_JSON} and ${OUT_MD} (${result.flows.length} risky flows)`,
  );
  return 0;
}

process.exitCode = main(process.argv.slice(2));
