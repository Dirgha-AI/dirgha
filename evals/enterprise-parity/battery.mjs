#!/usr/bin/env node
// Runs the frozen enterprise parity battery and writes one result JSON.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(HERE, "..", "..");
const argv = process.argv.slice(2);
const opt = (name, fallback) => { const i = argv.indexOf(`--${name}`); return i >= 0 ? argv[i + 1] ?? fallback : fallback; };
const outPath = opt("out", join(HERE, "result.json"));
const artifacts = opt("artifacts", null);
const only = opt("tasks", null)?.split(",").map((s) => s.trim()).filter(Boolean) ?? null;
if (!existsSync(join(REPO, "dist", "safety", "approval-contract.js"))) {
  process.stderr.write("enterprise-parity battery: dist/ is missing — run `npm run build` first\n");
  process.exit(2);
}
const files = readdirSync(join(HERE, "tasks")).filter((f) => /^ENT-\d+\.mjs$/.test(f)).sort();
const results = [];
for (const file of files) {
  const id = file.replace(/\.mjs$/, "");
  if (only && !only.includes(id)) continue;
  const args = [join(HERE, "tasks", file), "--json", ...(artifacts ? ["--artifacts", artifacts] : [])];
  const run = spawnSync(process.execPath, args, { encoding: "utf8", timeout: 180000 });
  const line = (run.stdout ?? "").trim().split("\n").filter(Boolean).pop();
  let parsed = null;
  try { parsed = JSON.parse(line); } catch {}
  const result = parsed ?? { id, name: id, ok: false, blocked: false, assertions: [{ name: "harness", ok: false, detail: `task crashed: ${(run.stderr || run.stdout || "").slice(0, 300)}` }], notes: [], durationMs: 0 };
  results.push(result);
  const status = result.blocked ? "BLOCKED" : result.ok ? "PASS" : "FAIL";
  const failing = result.assertions.filter((a) => a.ok === false).map((a) => `${a.name} (${a.detail})`);
  const suffix = failing.length ? ` — failing: ${failing.join("; ")}` : result.blocked ? ` — ${result.assertions[0]?.detail ?? "blocked"}` : "";
  process.stdout.write(`${status.padEnd(7)} ${result.id} ${result.name}${suffix}\n`);
}
const summary = { schema: "dirgha.enterprise-parity.result/v1", generatedAt: new Date().toISOString(), tasks: results, pass: results.filter((r) => r.ok === true).length, fail: results.filter((r) => r.ok === false).length, blocked: results.filter((r) => r.blocked).length };
mkdirSync(dirname(outPath), { recursive: true });
writeFileSync(outPath, JSON.stringify(summary, null, 2) + "\n");
process.stdout.write(`\n${summary.pass} pass · ${summary.fail} fail · ${summary.blocked} blocked → ${outPath}\n`);
process.exitCode = summary.fail > 0 ? 1 : 0;
