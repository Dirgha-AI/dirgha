/**
 * Accessible label/role model for the mobile shell.
 *
 * The audit is a pure function over a control tree, so TalkBack/Switch
 * expectations can be asserted in unit tests without a device: every
 * interactive control needs an accessible name, roles must be known, labels
 * must be unambiguous, status surfaces must announce, and touch targets must
 * meet the 48dp Android minimum. Rendered markup uses the same tree.
 */

export const A11Y_ROLES = [
  "button",
  "link",
  "tab",
  "textbox",
  "switch",
  "checkbox",
  "radio",
  "dialog",
  "status",
  "heading",
  "image",
  "list",
  "listitem",
] as const;

export type A11yRole = (typeof A11Y_ROLES)[number];

export const INTERACTIVE_ROLES: readonly A11yRole[] = [
  "button",
  "link",
  "tab",
  "textbox",
  "switch",
  "checkbox",
  "radio",
];

export interface A11yState {
  checked?: boolean;
  disabled?: boolean;
  selected?: boolean;
  expanded?: boolean;
  busy?: boolean;
}

export interface A11yNode {
  /** Stable id used in findings, never shown to a screen reader. */
  id: string;
  role: A11yRole | string;
  /** Accessible name; for a textbox this is the visible label. */
  label?: string;
  /** Extra instruction read after the name, never a duplicate of it. */
  hint?: string;
  state?: A11yState;
  /** Live-region politeness for status surfaces. */
  live?: "off" | "polite" | "assertive";
  widthDp?: number;
  heightDp?: number;
  /** Images that carry no meaning should be unlabeled and skipped. */
  decorative?: boolean;
}

export type A11yRule =
  | "unknown-role"
  | "missing-label"
  | "label-equals-hint"
  | "duplicate-label"
  | "small-touch-target"
  | "status-without-live-region"
  | "decorative-with-label";

export type A11ySeverity = "error" | "warning";

export interface A11yFinding {
  nodeId: string;
  rule: A11yRule;
  severity: A11ySeverity;
  message: string;
}

export interface A11yAuditOptions {
  /** Android minimum is 48dp; iOS guidance is 44pt. */
  minTouchTargetDp?: number;
}

const DEFAULT_MIN_TARGET = 48;

function isInteractive(role: string): boolean {
  return (INTERACTIVE_ROLES as readonly string[]).includes(role);
}

export function isKnownRole(role: string): role is A11yRole {
  return (A11Y_ROLES as readonly string[]).includes(role);
}

/**
 * What a screen reader announces for a node, e.g.
 * "Approve, button, disabled" or "Notifications, switch, checked".
 */
export function describeNode(node: A11yNode): string {
  const label = node.label?.trim();
  const parts = label ? [label, node.role] : [node.role];
  if (node.state?.checked !== undefined) {
    parts.push(node.state.checked ? "checked" : "not checked");
  }
  if (node.state?.selected) parts.push("selected");
  if (node.state?.expanded !== undefined) {
    parts.push(node.state.expanded ? "expanded" : "collapsed");
  }
  if (node.state?.disabled) parts.push("disabled");
  if (node.state?.busy) parts.push("busy");
  if (node.hint?.trim()) parts.push(node.hint.trim());
  return parts.join(", ");
}

export function auditA11y(
  nodes: readonly A11yNode[],
  options: A11yAuditOptions = {},
): A11yFinding[] {
  const minTarget = options.minTouchTargetDp ?? DEFAULT_MIN_TARGET;
  const findings: A11yFinding[] = [];
  const labels = new Map<string, string[]>();

  for (const node of nodes) {
    const label = node.label?.trim() ?? "";

    if (!isKnownRole(node.role)) {
      findings.push({
        nodeId: node.id,
        rule: "unknown-role",
        severity: "error",
        message: `unknown role "${node.role}"`,
      });
      continue;
    }

    if (node.decorative) {
      if (label) {
        findings.push({
          nodeId: node.id,
          rule: "decorative-with-label",
          severity: "warning",
          message: "decorative node should not have an accessible name",
        });
      }
      continue;
    }

    if (
      (isInteractive(node.role) ||
        node.role === "dialog" ||
        node.role === "heading") &&
      label.length === 0
    ) {
      findings.push({
        nodeId: node.id,
        rule: "missing-label",
        severity: "error",
        message: `${node.role} needs an accessible name`,
      });
    }

    if (label && node.hint?.trim() === label) {
      findings.push({
        nodeId: node.id,
        rule: "label-equals-hint",
        severity: "warning",
        message: "hint repeats the label; screen readers announce it twice",
      });
    }

    if (isInteractive(node.role) && label) {
      const key = label.toLowerCase();
      labels.set(key, [...(labels.get(key) ?? []), node.id]);
    }

    if (node.role === "status" && (!node.live || node.live === "off")) {
      findings.push({
        nodeId: node.id,
        rule: "status-without-live-region",
        severity: "warning",
        message: "status should be a polite or assertive live region",
      });
    }

    if (isInteractive(node.role)) {
      for (const [axis, size] of [
        ["width", node.widthDp],
        ["height", node.heightDp],
      ] as const) {
        if (size !== undefined && size < minTarget) {
          findings.push({
            nodeId: node.id,
            rule: "small-touch-target",
            severity: "warning",
            message: `${axis} ${size}dp is below the ${minTarget}dp minimum`,
          });
        }
      }
    }
  }

  for (const [label, ids] of labels) {
    if (ids.length > 1) {
      for (const id of ids) {
        findings.push({
          nodeId: id,
          rule: "duplicate-label",
          severity: "warning",
          message: `label "${label}" is shared by ${ids.join(", ")}; TalkBack cannot tell them apart`,
        });
      }
    }
  }

  return findings;
}

/** Convenience: true when no finding is an error. */
export function hasBlockingA11yIssue(
  findings: readonly A11yFinding[],
): boolean {
  return findings.some((finding) => finding.severity === "error");
}
