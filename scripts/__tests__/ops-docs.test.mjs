/**
 * Tests for the ops configuration and runbook documents: the SLA schedule,
 * synthetic-check config, on-call rota template and the operations docs.
 *
 * See docs/operations/SLA-SCHEDULE.md, docs/operations/INCIDENT-RESPONSE-COMMS.md
 * and docs/operations/ONCALL-ROTA.md.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import { CANONICAL } from "../check-vuln-window.mjs";
import { DEFAULT_BURN_RULES, validateConfig } from "../slo-synthetic.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const read = (relative) => readFileSync(join(ROOT, relative), "utf8");

function slugify(heading) {
  return heading
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s-]/gu, "")
    .trim()
    .replace(/\s+/g, "-");
}

test("ops/sla-schedule.json is a complete draft schedule", () => {
  const schedule = JSON.parse(read("ops/sla-schedule.json"));
  assert.equal(schedule.schema, "dirgha.sla-schedule/v1");
  assert.equal(schedule.status, "draft-for-enterprise-contracting");
  assert.match(schedule.note, /not a public offer/i);
  assert.equal(schedule.vulnerabilityResponse, CANONICAL);
  assert.deepEqual(schedule.tiers.map((tier) => tier.id), ["community", "pilot", "enterprise"]);
  assert.equal(schedule.tiers.find((tier) => tier.id === "enterprise").availabilityTarget, 0.999);
  assert.equal(schedule.tiers.find((tier) => tier.id === "pilot").availabilityTarget, 0.99);
  assert.deepEqual(schedule.severities.map((severity) => severity.id), ["sev1", "sev2", "sev3", "sev4"]);
  for (const severity of schedule.severities) {
    assert.ok(severity.definition.length > 20);
    assert.ok(Array.isArray(severity.examples) && severity.examples.length > 0);
    assert.equal(typeof severity.page, "boolean");
  }
  assert.equal(schedule.severities[0].page, true);
  assert.equal(schedule.severities[3].page, false);
  assert.equal(schedule.uptime.targets.enterprise, 0.999);
  assert.equal(schedule.uptime.errorBudgetMinutesPer30Days["0.999"], 43.2);
  assert.equal(schedule.maintenance.noticeHours, 48);
  assert.equal(schedule.recovery.topology.includes("no automatic failover"), true);
});

test("ops/synthetic-checks.json validates and carries the documented burn rules", () => {
  const config = validateConfig(JSON.parse(read("ops/synthetic-checks.json")));
  assert.ok(config.targets.length >= 1);
  for (const target of config.targets) {
    assert.ok(target.description.length > 0, `target ${target.id} keeps its description`);
    assert.equal(target.slo.availabilityTarget, 0.999);
    assert.equal(target.slo.latencyP95Ms, 1000);
  }
  assert.deepEqual(config.burnRate, DEFAULT_BURN_RULES);
});

test("ops/oncall-rota.template.yaml is a placeholder-only template", () => {
  const template = read("ops/oncall-rota.template.yaml");
  assert.match(template, /^schema: dirgha\.oncall-rota\/v1$/m);
  assert.match(template, /sev1_24x7: false/);
  assert.ok(template.includes("<primary-oncall-name>"));
  assert.ok(template.includes("<pager-or-email>"));
  const withoutDates = template.replace(/\d{4}-\d{2}-\d{2}/g, "");
  assert.ok(!/\+?\d[\d\s-]{7,}\d/.test(withoutDates), "template must not contain a phone number");
  assert.ok(!/sk-|ghp_|github_pat_|Bearer /.test(template), "template must not contain a secret");
});

test("the operations docs exist and keep their required sections", () => {
  const sla = read("docs/operations/SLA-SCHEDULE.md");
  assert.ok(sla.includes("not a public offer"));
  assert.ok(sla.includes("## Severity tiers (Sev1–Sev4)"));
  assert.ok(sla.includes("## Support tiers"));
  assert.ok(sla.includes(CANONICAL));
  const ir = read("docs/operations/INCIDENT-RESPONSE-COMMS.md");
  assert.ok(ir.includes("## 5. First 15 minutes"));
  assert.ok(ir.includes("## 12. Tabletop and game-day record"));
  const oncall = read("docs/operations/ONCALL-ROTA.md");
  assert.ok(oncall.includes("## Coverage today (honest statement)"));
  assert.ok(oncall.includes("## Escalation ladder"));
  const status = read("docs/operations/STATUS-PAGE.md");
  assert.ok(status.includes("## Honesty rules"));
  const burn = read("docs/operations/SLO-BURN-PLAN.md");
  assert.ok(burn.includes("## Alert rules"));
  assert.ok(burn.includes("## Simulated result (2026-12-27)"));
  const drill = read("docs/operations/RTO-RPO-DRILL.md");
  assert.ok(drill.includes("## Measured numbers (2026-12-27)"));
});

test("cross-document anchors resolve to real headings", () => {
  const files = {
    "docs/operations/SLA-SCHEDULE.md": read("docs/operations/SLA-SCHEDULE.md"),
    "docs/operations/INCIDENT-RESPONSE-COMMS.md": read("docs/operations/INCIDENT-RESPONSE-COMMS.md"),
    "docs/operations/ONCALL-ROTA.md": read("docs/operations/ONCALL-ROTA.md"),
    "docs/operations/RTO-RPO-DRILL.md": read("docs/operations/RTO-RPO-DRILL.md"),
  };
  const slugs = new Map(
    Object.entries(files).map(([file, text]) => [
      file,
      new Set(
        text
          .split("\n")
          .filter((line) => /^#{1,6}\s/.test(line))
          .map((line) => slugify(line.replace(/^#{1,6}\s+/, ""))),
      ),
    ]),
  );
  const linkPattern = /\]\(([A-Za-z0-9._-]+\.md)(#[a-z0-9-]+)?\)/g;
  let checked = 0;
  for (const [file, text] of Object.entries(files)) {
    let match;
    while ((match = linkPattern.exec(text)) !== null) {
      const target = join(dirname(file), match[1]);
      if (!(target in files)) continue;
      if (!match[2]) continue;
      const anchor = match[2].slice(1);
      assert.ok(slugs.get(target).has(anchor), `${file} links to missing anchor ${match[1]}${match[2]}`);
      checked += 1;
    }
  }
  assert.ok(checked >= 3, `expected at least 3 cross-document anchors, checked ${checked}`);
});
