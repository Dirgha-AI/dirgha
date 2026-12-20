/**
 * VoiceOver markup: labels, roles, hints, focus order for the key flows.
 *
 * Run with:
 *   node --experimental-strip-types --test mobile/test/voiceover.test.ts
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  KEY_FLOWS,
  approvalSheetFlow,
  auditA11yFlow,
  flattenA11y,
  type A11yFlow,
  type A11yNode,
} from "../src/ios/voiceover.ts";

function clone(flow: A11yFlow): A11yFlow {
  return structuredClone(flow);
}

function find(node: A11yNode, id: string): A11yNode | undefined {
  if (node.id === id) return node;
  for (const child of node.children ?? []) {
    const hit = find(child, id);
    if (hit) return hit;
  }
  return undefined;
}

test("every key flow passes with zero findings", () => {
  assert.ok(KEY_FLOWS.length >= 4);
  for (const flow of KEY_FLOWS) {
    assert.deepEqual(auditA11yFlow(flow), [], flow.id);
  }
});

test("the approval sheet names its actions and orders focus deliberately", () => {
  const nodes = flattenA11y(approvalSheetFlow.root);
  const approve = nodes.find((node) => node.id === "approval.approve");
  const deny = nodes.find((node) => node.id === "approval.deny");
  assert.equal(approve?.role, "button");
  assert.equal(approve?.label, "Approve");
  assert.match(approve?.hint ?? "", /Face ID/);
  assert.equal(deny?.label, "Deny");
  assert.deepEqual(approvalSheetFlow.focusOrder, ["approval.approve", "approval.deny"]);
});

test("the pairing flow exposes scan, manual entry and submit in order", () => {
  const flow = KEY_FLOWS.find((entry) => entry.id === "pairing");
  assert.ok(flow);
  assert.deepEqual(flow.focusOrder, ["pairing.scan", "pairing.manual", "pairing.submit"]);
  const manual = find(flow.root, "pairing.manual");
  assert.equal(manual?.role, "textbox");
  assert.equal(manual?.label, "Pairing code");
});

test("a missing label on an interactive node is an error", () => {
  const flow = clone(approvalSheetFlow);
  const approve = find(flow.root, "approval.approve");
  assert.ok(approve);
  approve.label = "";
  const findings = auditA11yFlow(flow);
  assert.ok(findings.some((finding) => finding.rule === "interactive-needs-label" && finding.nodeId === "approval.approve"));
});

test("reversed focus order is an error", () => {
  const flow = clone(approvalSheetFlow);
  flow.focusOrder = [...flow.focusOrder].reverse();
  assert.ok(auditA11yFlow(flow).some((finding) => finding.rule === "focus-order-mismatch"));
});

test("missing, duplicate and unknown focus entries are errors", () => {
  const missing = clone(approvalSheetFlow);
  missing.focusOrder = ["approval.approve"];
  assert.ok(auditA11yFlow(missing).some((finding) => finding.rule === "focus-order-missing"));

  const duplicate = clone(approvalSheetFlow);
  duplicate.focusOrder = ["approval.approve", "approval.approve", "approval.deny"];
  assert.ok(auditA11yFlow(duplicate).some((finding) => finding.rule === "focus-order-duplicate"));

  const unknown = clone(approvalSheetFlow);
  unknown.focusOrder = [...unknown.focusOrder, "approval.ghost"];
  assert.ok(auditA11yFlow(unknown).some((finding) => finding.rule === "focus-order-unknown"));
});

test("hidden or disabled nodes cannot be focusable", () => {
  const hidden = clone(approvalSheetFlow);
  const approve = find(hidden.root, "approval.approve");
  assert.ok(approve);
  approve.hidden = true;
  assert.ok(auditA11yFlow(hidden).some((finding) => finding.rule === "hidden-focusable"));

  const disabled = clone(approvalSheetFlow);
  const deny = find(disabled.root, "approval.deny");
  assert.ok(deny);
  deny.disabled = true;
  assert.ok(auditA11yFlow(disabled).some((finding) => finding.rule === "disabled-focusable"));
});

test("headings need a label and a level, and ids must be unique", () => {
  const flow = clone(approvalSheetFlow);
  const heading = find(flow.root, "approval.heading");
  assert.ok(heading);
  heading.level = undefined;
  assert.ok(auditA11yFlow(flow).some((finding) => finding.rule === "heading-needs-level"));

  const duplicate = clone(approvalSheetFlow);
  const summary = find(duplicate.root, "approval.summary");
  assert.ok(summary);
  summary.id = "approval.heading";
  assert.ok(auditA11yFlow(duplicate).some((finding) => finding.rule === "unique-id"));
});

test("state-changing actions need a hint and status needs a live region", () => {
  const flow = clone(approvalSheetFlow);
  const approve = find(flow.root, "approval.approve");
  assert.ok(approve);
  approve.hint = undefined;
  assert.ok(auditA11yFlow(flow).some((finding) => finding.rule === "action-needs-hint"));

  const status = clone(approvalSheetFlow);
  const live = find(status.root, "approval.status");
  assert.ok(live);
  live.live = undefined;
  assert.ok(auditA11yFlow(status).some((finding) => finding.rule === "status-needs-live"));
});
