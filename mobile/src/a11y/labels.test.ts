import test from "node:test";
import assert from "node:assert/strict";
import {
  auditA11y,
  describeNode,
  hasBlockingA11yIssue,
  isKnownRole,
} from "./labels.ts";
import type { A11yNode } from "./labels.ts";

const APPROVAL_SCREEN: A11yNode[] = [
  { id: "sheet", role: "dialog", label: "Approval request" },
  { id: "title", role: "heading", label: "Run shell command" },
  {
    id: "waiting",
    role: "status",
    label: "Waiting for your decision",
    live: "polite",
  },
  {
    id: "approve",
    role: "button",
    label: "Approve",
    hint: "Runs the command once",
    widthDp: 160,
    heightDp: 48,
  },
  { id: "deny", role: "button", label: "Deny", widthDp: 160, heightDp: 48 },
  {
    id: "notify",
    role: "switch",
    label: "Notifications",
    state: { checked: true },
    widthDp: 48,
    heightDp: 48,
  },
  { id: "reason", role: "textbox", label: "Reason", widthDp: 320, heightDp: 48 },
  { id: "details", role: "link", label: "View details", heightDp: 48 },
  { id: "logo", role: "image", decorative: true },
];

test("a well-formed approval screen has no findings", () => {
  const findings = auditA11y(APPROVAL_SCREEN);
  assert.deepEqual(findings, []);
  assert.equal(hasBlockingA11yIssue(findings), false);
});

test("catches unlabeled controls, unknown roles and ambiguous labels", () => {
  const bad: A11yNode[] = [
    { id: "b1", role: "button" },
    { id: "b2", role: "widget", label: "Mystery" },
    { id: "b3", role: "button", label: "Retry" },
    { id: "b4", role: "button", label: "retry" },
    { id: "b5", role: "button", label: "Small", widthDp: 32, heightDp: 48 },
    { id: "b6", role: "status", label: "Saved" },
    { id: "b7", role: "image", decorative: true, label: "logo" },
    { id: "b8", role: "textbox", label: "Name", hint: "Name" },
  ];
  const findings = auditA11y(bad);
  assert.deepEqual(
    findings.map((finding) => finding.rule).sort(),
    [
      "decorative-with-label",
      "duplicate-label",
      "duplicate-label",
      "label-equals-hint",
      "missing-label",
      "small-touch-target",
      "status-without-live-region",
      "unknown-role",
    ],
  );
  assert.equal(hasBlockingA11yIssue(findings), true);

  const duplicate = findings.filter(
    (finding) => finding.rule === "duplicate-label",
  );
  assert.deepEqual(
    duplicate.map((finding) => finding.nodeId).sort(),
    ["b3", "b4"],
  );
});

test("the touch-target minimum is configurable", () => {
  const node: A11yNode = {
    id: "n",
    role: "button",
    label: "Go",
    widthDp: 44,
    heightDp: 44,
  };
  assert.equal(
    auditA11y([node]).some((f) => f.rule === "small-touch-target"),
    true,
  );
  assert.equal(
    auditA11y([node], { minTouchTargetDp: 44 }).some(
      (f) => f.rule === "small-touch-target",
    ),
    false,
  );
});

test("describes what a screen reader announces", () => {
  assert.equal(
    describeNode({ id: "a", role: "button", label: "Approve", state: { disabled: true } }),
    "Approve, button, disabled",
  );
  assert.equal(
    describeNode({
      id: "b",
      role: "switch",
      label: "Notifications",
      state: { checked: true },
    }),
    "Notifications, switch, checked",
  );
  assert.equal(
    describeNode({ id: "c", role: "tab", label: "Runs", state: { selected: true } }),
    "Runs, tab, selected",
  );
  assert.equal(
    describeNode({ id: "d", role: "status", label: "Saved", live: "polite" }),
    "Saved, status",
  );
  // No label: fall back to the role so the announcement is never empty.
  assert.equal(describeNode({ id: "e", role: "button" }), "button");
});

test("role validation", () => {
  assert.equal(isKnownRole("button"), true);
  assert.equal(isKnownRole("heading"), true);
  assert.equal(isKnownRole("widget"), false);
});
