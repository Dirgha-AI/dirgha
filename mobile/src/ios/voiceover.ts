/**
 * VoiceOver accessibility model (M12).
 *
 * Flows are described as accessibility trees plus their intended focus order,
 * so labels, roles, hints and order can be checked in CI without a device.
 * The audit is deliberately strict: interactive nodes need a label, headings
 * need a level, hidden or disabled nodes must not be focusable, every
 * focusable node appears in the focus order exactly once, and the focus order
 * must follow document order.
 */

export type A11yRole =
  | "screen"
  | "heading"
  | "text"
  | "button"
  | "link"
  | "textbox"
  | "switch"
  | "list"
  | "listitem"
  | "dialog"
  | "alert"
  | "status"
  | "image";

export interface A11yNode {
  id: string;
  role: A11yRole;
  label?: string;
  hint?: string;
  value?: string;
  level?: number;
  hidden?: boolean;
  disabled?: boolean;
  focusable?: boolean;
  live?: "polite" | "assertive";
  children?: A11yNode[];
}

export interface A11yFlow {
  id: string;
  title: string;
  root: A11yNode;
  focusOrder: string[];
}

export type A11ySeverity = "error" | "warning";

export interface A11yFinding {
  nodeId: string;
  rule: string;
  severity: A11ySeverity;
  message: string;
}

const INTERACTIVE: ReadonlySet<A11yRole> = new Set(["button", "link", "textbox", "switch"]);
const LEAF: ReadonlySet<A11yRole> = new Set(["heading", "text", "button", "link", "textbox", "switch", "image"]);
const ACTION_WITH_HINT = /(?:^|[.\-_])(?:approve|deny|revoke|delete|remove|scan|pair|sign-?out)(?:$|[.\-_])/i;

export function flattenA11y(root: A11yNode): A11yNode[] {
  const out: A11yNode[] = [];
  const walk = (node: A11yNode): void => {
    out.push(node);
    for (const child of node.children ?? []) walk(child);
  };
  walk(root);
  return out;
}

export function auditA11yFlow(flow: A11yFlow): A11yFinding[] {
  const findings: A11yFinding[] = [];
  const add = (nodeId: string, rule: string, severity: A11ySeverity, message: string): void => {
    findings.push({ nodeId, rule, severity, message });
  };

  const nodes = flattenA11y(flow.root);
  const seen = new Set<string>();
  for (const node of nodes) {
    if (seen.has(node.id)) add(node.id, "unique-id", "error", `Duplicate accessibility id "${node.id}".`);
    seen.add(node.id);

    if (node.label !== undefined && node.label.trim().length === 0) {
      add(node.id, "empty-label", "error", "Labels must not be empty.");
    }
    if (INTERACTIVE.has(node.role) && !node.label?.trim()) {
      add(node.id, "interactive-needs-label", "error", `${node.role} needs a label.`);
    }
    if (node.role === "heading") {
      if (!node.label?.trim()) add(node.id, "heading-needs-label", "error", "Heading needs a label.");
      if (node.level === undefined || node.level < 1 || node.level > 6) {
        add(node.id, "heading-needs-level", "error", "Heading needs a level from 1 to 6.");
      }
    }
    if (node.role === "image" && !node.label?.trim()) {
      add(node.id, "image-needs-label", "error", "Image needs a label or must be removed from the tree.");
    }
    if (node.role === "status" && !node.live) {
      add(node.id, "status-needs-live", "warning", "Status updates should be announced with a live region.");
    }
    if (node.hidden && node.focusable) {
      add(node.id, "hidden-focusable", "error", "Hidden nodes must not be focusable.");
    }
    if (node.disabled && node.focusable) {
      add(node.id, "disabled-focusable", "error", "Disabled nodes must not be focusable.");
    }
    if (LEAF.has(node.role) && (node.children?.length ?? 0) > 0) {
      add(node.id, "leaf-has-children", "error", `${node.role} must be a leaf node.`);
    }
    if (node.focusable && ACTION_WITH_HINT.test(node.id) && !node.hint?.trim()) {
      add(node.id, "action-needs-hint", "error", "Actions that change state need a hint.");
    }
  }

  const focusable = nodes.filter((node) => node.focusable && !node.hidden && !node.disabled).map((node) => node.id);
  const orderSeen = new Set<string>();
  for (const id of flow.focusOrder) {
    if (!seen.has(id)) {
      add(id, "focus-order-unknown", "error", "Focus order refers to a node that is not in the tree.");
    } else if (!focusable.includes(id)) {
      add(id, "focus-order-not-focusable", "error", "Focus order includes a node that is not focusable.");
    }
    if (orderSeen.has(id)) add(id, "focus-order-duplicate", "error", "Focus order lists a node twice.");
    orderSeen.add(id);
  }
  for (const id of focusable) {
    if (!orderSeen.has(id)) add(id, "focus-order-missing", "error", "Focusable node is missing from the focus order.");
  }
  const documentOrder = focusable.filter((id) => orderSeen.has(id));
  if (documentOrder.join("\u0000") !== flow.focusOrder.join("\u0000")) {
    add(flow.root.id, "focus-order-mismatch", "error", "Focus order must follow document order.");
  }

  return findings;
}

const APPROVE_HINT = "Requires Face ID. The agent continues after you approve.";
const DENY_HINT = "Stops this run. Nothing is executed.";

export const approvalSheetFlow: A11yFlow = {
  id: "approval-sheet",
  title: "Approval sheet",
  root: {
    id: "approval.root",
    role: "dialog",
    label: "Approval request",
    children: [
      { id: "approval.heading", role: "heading", label: "Run approval", level: 1 },
      {
        id: "approval.summary",
        role: "text",
        label: "The agent wants to run a command in your workspace.",
        value: "npm test",
      },
      {
        id: "approval.approve",
        role: "button",
        label: "Approve",
        hint: APPROVE_HINT,
        focusable: true,
      },
      {
        id: "approval.deny",
        role: "button",
        label: "Deny",
        hint: DENY_HINT,
        focusable: true,
      },
      { id: "approval.status", role: "status", label: "Waiting for your decision", live: "polite" },
    ],
  },
  focusOrder: ["approval.approve", "approval.deny"],
};

export const inboxFlow: A11yFlow = {
  id: "approvals-inbox",
  title: "Approvals inbox",
  root: {
    id: "inbox.root",
    role: "screen",
    label: "Approvals",
    children: [
      { id: "inbox.heading", role: "heading", label: "Approvals", level: 1 },
      {
        id: "inbox.list",
        role: "list",
        label: "Waiting for you",
        children: [
          {
            id: "inbox.item-1",
            role: "listitem",
            label: "Deploy to production",
            children: [
              {
                id: "inbox.review-1",
                role: "button",
                label: "Review deploy to production",
                hint: "Opens the approval sheet.",
                focusable: true,
              },
            ],
          },
          {
            id: "inbox.item-2",
            role: "listitem",
            label: "Rotate API key",
            children: [
              {
                id: "inbox.review-2",
                role: "button",
                label: "Review API key rotation",
                hint: "Opens the approval sheet.",
                focusable: true,
              },
            ],
          },
        ],
      },
      { id: "inbox.status", role: "status", label: "2 approvals waiting", live: "polite" },
      {
        id: "inbox.refresh",
        role: "button",
        label: "Refresh",
        hint: "Checks for new approvals.",
        focusable: true,
      },
    ],
  },
  focusOrder: ["inbox.review-1", "inbox.review-2", "inbox.refresh"],
};

export const pairingFlow: A11yFlow = {
  id: "pairing",
  title: "Pair this device",
  root: {
    id: "pairing.root",
    role: "screen",
    label: "Pair this device",
    children: [
      { id: "pairing.heading", role: "heading", label: "Pair this device", level: 1 },
      {
        id: "pairing.instructions",
        role: "text",
        label: "Point the camera at the QR code shown in Dirgha on your computer.",
      },
      {
        id: "pairing.scan",
        role: "button",
        label: "Scan QR code",
        hint: "Opens the camera. You can enter the code manually if camera access is off.",
        focusable: true,
      },
      {
        id: "pairing.manual",
        role: "textbox",
        label: "Pairing code",
        hint: "Paste the code shown on your computer.",
        focusable: true,
      },
      {
        id: "pairing.submit",
        role: "button",
        label: "Pair",
        hint: "Links this device to your account.",
        focusable: true,
      },
      { id: "pairing.status", role: "status", label: "Camera is off", live: "polite" },
    ],
  },
  focusOrder: ["pairing.scan", "pairing.manual", "pairing.submit"],
};

export const pushPermissionFlow: A11yFlow = {
  id: "push-permission",
  title: "Notification permission",
  root: {
    id: "push.root",
    role: "screen",
    label: "Notifications",
    children: [
      { id: "push.heading", role: "heading", label: "Stay on top of approvals", level: 1 },
      {
        id: "push.explainer",
        role: "text",
        label: "Notifications let you review runs from the lock screen.",
      },
      {
        id: "push.enable",
        role: "switch",
        label: "Allow notifications",
        value: "off",
        focusable: true,
      },
      {
        id: "push.not-now",
        role: "button",
        label: "Not now",
        hint: "Approvals stay in your inbox.",
        focusable: true,
      },
      { id: "push.status", role: "status", label: "Notifications are off", live: "polite" },
    ],
  },
  focusOrder: ["push.enable", "push.not-now"],
};

export const KEY_FLOWS: readonly A11yFlow[] = [
  approvalSheetFlow,
  inboxFlow,
  pairingFlow,
  pushPermissionFlow,
];
