/**
 * Approval sheet state matrix and round-trip evidence.
 *
 * sheet.test.ts covers the happy path and a few single states; this file is
 * the exhaustive matrix: every phase's model contract, terminal labels, the
 * armed-confirm boundary, the expiry boundary, and the full
 * pending -> approved / pending -> denied presenter round-trip with the
 * phase sequence the person actually sees.
 */

import test from "node:test";
import assert from "node:assert/strict";
import { auditA11y } from "../a11y/labels.ts";
import type { A11yNode } from "../a11y/labels.ts";
import { BiometricStepUp } from "./biometrics.ts";
import type { BiometricGate } from "./biometrics.ts";
import { ApprovalRoundTrip } from "./decide.ts";
import type { ApprovalPhase, ApprovalState } from "./decide.ts";
import { ApprovalOutbox, MemoryOutboxStore } from "./outbox.ts";
import {
  APPROVAL_SHEET_CSS,
  ApprovalSheetPresenter,
  buildApprovalSheetModel,
  renderApprovalSheet,
} from "./sheet.ts";
import type { ApprovalSheetHost, ApprovalSheetModel } from "./sheet.ts";
import { ApprovalAckTracker } from "./sse.ts";
import type { ApprovalSummary, DecideApiResult, DecideRequest } from "./types.ts";

const NOW = Date.parse("2026-12-19T00:30:00.000Z");

function approval(overrides: Partial<ApprovalSummary> = {}): ApprovalSummary {
  return {
    id: "apr_1",
    tool: "shell",
    action: "run",
    target: "npm test",
    status: "pending",
    requestedAt: "2026-12-19T00:00:00.000Z",
    expiresAt: "2026-12-19T01:00:00.000Z",
    ...overrides,
  };
}

function stateFor(phase: ApprovalPhase): ApprovalState {
  const status: ApprovalSummary["status"] =
    phase === "acked"
      ? "approved"
      : phase === "expired"
        ? "expired"
        : phase === "cancelled"
          ? "cancelled"
          : "pending";
  return {
    approval: approval({ status }),
    phase,
    ...(phase === "submitting" || phase === "awaiting_ack" ? { decision: "approve" as const } : {}),
    updatedAt: NOW,
  };
}

interface RecordingHost extends ApprovalSheetHost {
  html: string;
  history: string[];
  focused: string[];
}

function recordingHost(): RecordingHost {
  return {
    html: "",
    history: [],
    focused: [],
    setHtml(html: string) {
      this.html = html;
      this.history.push(html);
    },
    focus(selector: string) {
      this.focused.push(selector);
    },
  };
}

function phaseOf(html: string): string | undefined {
  return /data-phase="([^"]+)"/.exec(html)?.[1];
}

function seenPhases(host: RecordingHost): string[] {
  const phases: string[] = [];
  for (const html of host.history) {
    const phase = phaseOf(html);
    if (phase && phases[phases.length - 1] !== phase) phases.push(phase);
  }
  return phases;
}

interface PresenterHarness {
  presenter: ApprovalSheetPresenter;
  host: RecordingHost;
  requests: DecideRequest[];
  advance(ms: number): void;
}

function createPresenter(options: { biometrics?: BiometricGate } = {}): PresenterHarness {
  let now = NOW;
  const biometrics: BiometricGate =
    options.biometrics ?? {
      availability: async () => "available",
      authenticate: async () => ({ ok: true }),
    };
  const requests: DecideRequest[] = [];
  const tracker = new ApprovalAckTracker();
  const roundTrip = new ApprovalRoundTrip({
    api: {
      get: async () => ({ kind: "ok", approval: approval() }),
      decide: async (request) => {
        requests.push(request);
        const result: DecideApiResult = {
          kind: "ok",
          approval: approval({
            status: request.decision === "approve" ? "approved" : "refused",
          }),
        };
        tracker.handle({
          id: `evt_${requests.length}`,
          type: "approval.decided",
          approvalId: request.approvalId,
          status: result.approval.status,
          receivedAt: now,
        });
        return result;
      },
    },
    session: { reauthenticate: async () => true },
    stepUp: new BiometricStepUp(biometrics),
    acks: tracker,
    outbox: new ApprovalOutbox({ store: new MemoryOutboxStore() }),
    clock: { now: () => now },
    ids: () => "key_1",
  });
  const host = recordingHost();
  const presenter = new ApprovalSheetPresenter({
    roundTrip,
    biometrics,
    host,
    clock: { now: () => now },
    confirmWindowMs: 5_000,
  });
  return {
    presenter,
    host,
    requests,
    advance: (ms: number) => {
      now += ms;
    },
  };
}

async function waitFor(predicate: () => boolean, attempts = 30): Promise<void> {
  for (let i = 0; i < attempts; i += 1) {
    if (predicate()) return;
    await Promise.resolve();
  }
  throw new Error("condition was not met");
}

const PHASES: readonly ApprovalPhase[] = [
  "pending",
  "step_up",
  "submitting",
  "awaiting_ack",
  "acked",
  "queued",
  "conflict",
  "expired",
  "cancelled",
  "unauthorized",
  "failed",
];

const EXPECTED: Record<
  ApprovalPhase,
  { tone: ApprovalSheetModel["tone"]; disabled: boolean; busy: boolean }
> = {
  pending: { tone: "info", disabled: false, busy: false },
  step_up: { tone: "info", disabled: false, busy: false },
  submitting: { tone: "info", disabled: true, busy: true },
  awaiting_ack: { tone: "info", disabled: true, busy: true },
  acked: { tone: "success", disabled: true, busy: false },
  queued: { tone: "warning", disabled: false, busy: false },
  conflict: { tone: "warning", disabled: false, busy: false },
  expired: { tone: "error", disabled: true, busy: false },
  cancelled: { tone: "warning", disabled: true, busy: false },
  unauthorized: { tone: "error", disabled: false, busy: false },
  failed: { tone: "error", disabled: false, busy: false },
};

test("every phase renders one complete sheet model", () => {
  for (const phase of PHASES) {
    const model = buildApprovalSheetModel({
      state: stateFor(phase),
      biometrics: "available",
      now: NOW,
    });
    const expected = EXPECTED[phase];

    assert.equal(model.phase, phase);
    assert.equal(model.tone, expected.tone, `${phase} tone`);
    assert.equal(model.approve.disabled, expected.disabled, `${phase} approve disabled`);
    assert.equal(model.deny.disabled, expected.disabled, `${phase} deny disabled`);
    assert.equal(model.approve.busy, expected.busy, `${phase} approve busy`);
    assert.equal(model.deny.busy, false, `${phase} deny busy`);
    assert.equal(model.canDismiss, !expected.busy, `${phase} canDismiss`);

    const expectedApproveLabel = phase === "acked" ? "Approved" : "Approve";
    const expectedTitle =
      phase === "acked"
        ? "run approved"
        : phase === "expired"
          ? "run expired"
          : phase === "cancelled"
            ? "run cancelled"
            : "run needs approval";
    assert.equal(model.approve.decision, "approve");
    assert.equal(model.deny.decision, "deny");
    assert.equal(model.approve.label, expectedApproveLabel, `${phase} approve label`);
    assert.equal(model.deny.label, "Deny", `${phase} deny label`);
    assert.equal(model.title, expectedTitle, `${phase} title`);
    assert.ok(model.liveMessage.length > 0, `${phase} has a live message`);
    assert.ok(model.biometricHint.length > 0, `${phase} has a biometric hint`);

    const html = renderApprovalSheet(model);
    assert.match(html, new RegExp(`data-phase="${phase}"`));
    assert.equal((html.match(/data-decision="approve"/g) ?? []).length, 1);
    assert.equal((html.match(/data-decision="deny"/g) ?? []).length, 1);
    assert.match(
      html,
      new RegExp(`data-decision="approve"[^>]*aria-disabled="${expected.disabled}"`),
    );
    assert.match(html, new RegExp(`data-decision="deny"[^>]*aria-disabled="${expected.disabled}"`));
  }
});

test("round-trip: pending -> armed -> approved, with the phase sequence the person sees", async () => {
  const h = createPresenter();
  await h.presenter.open(approval());
  assert.equal(phaseOf(h.host.html), "pending");
  assert.match(h.host.html, /data-decision="approve"[^>]*>Approve</);
  assert.match(h.host.html, /data-decision="deny"[^>]*>Deny</);

  assert.equal(h.presenter.press("approve"), "armed");
  assert.match(h.host.html, /data-decision="approve"[^>]*data-confirm="true"/);
  assert.match(h.host.html, />Confirm approve</);
  assert.equal(h.requests.length, 0);

  assert.equal(h.presenter.press("approve"), "submitted");
  await waitFor(() => phaseOf(h.host.html) === "acked");
  assert.equal(h.requests.length, 1);
  assert.equal(h.requests[0]?.idempotencyKey, "key_1");
  assert.match(h.host.html, /<h1[^>]*>run approved<\/h1>/);
  assert.match(h.host.html, /data-decision="approve"[^>]*>Approved</);
  assert.match(h.host.html, /data-decision="deny"[^>]*>Deny</);
  assert.match(h.host.html, /Approved\. The agent is continuing\./);
  assert.deepEqual(seenPhases(h.host), ["pending", "step_up", "submitting", "awaiting_ack", "acked"]);
});

test("round-trip: pending -> denied, and deny never asks for biometrics", async () => {
  let biometricCalls = 0;
  const h = createPresenter({
    biometrics: {
      availability: async () => "available",
      authenticate: async () => {
        biometricCalls += 1;
        return { ok: true };
      },
    },
  });
  await h.presenter.open(approval());
  assert.equal(h.presenter.press("deny"), "armed");
  assert.match(h.host.html, />Confirm deny</);
  assert.equal(h.presenter.press("deny"), "submitted");
  await waitFor(() => phaseOf(h.host.html) === "acked");

  assert.equal(h.requests[0]?.decision, "deny");
  assert.equal(biometricCalls, 0);
  assert.match(h.host.html, /<h1[^>]*>run denied<\/h1>/);
  assert.match(h.host.html, /data-decision="deny"[^>]*>Denied</);
  assert.match(h.host.html, /Denied\. The agent was told\./);
  assert.deepEqual(seenPhases(h.host), ["pending", "submitting", "awaiting_ack", "acked"]);
});

test("terminal statuses keep terminal labels instead of re-offering the action", () => {
  const approved = buildApprovalSheetModel({
    state: { approval: approval({ status: "approved" }), phase: "acked", updatedAt: NOW },
    biometrics: "available",
    now: NOW,
  });
  assert.equal(approved.title, "run approved");
  assert.equal(approved.approve.label, "Approved");
  assert.equal(approved.deny.label, "Deny");
  assert.equal(approved.tone, "success");
  assert.equal(approved.approve.disabled, true);
  assert.equal(approved.deny.disabled, true);

  const refused = buildApprovalSheetModel({
    state: { approval: approval({ status: "refused" }), phase: "acked", updatedAt: NOW },
    biometrics: "available",
    now: NOW,
  });
  assert.equal(refused.title, "run denied");
  assert.equal(refused.deny.label, "Denied");
  assert.equal(refused.approve.label, "Approve");

  const expired = buildApprovalSheetModel({
    state: { approval: approval({ status: "expired" }), phase: "expired", updatedAt: NOW },
    biometrics: "available",
    now: NOW,
  });
  assert.equal(expired.title, "run expired");
  assert.equal(expired.tone, "error");
  assert.equal(expired.expired, true);
});

test("armed confirm is honoured at exactly its expiry and cleared one ms later", () => {
  const armed = { decision: "deny" as const, expiresAt: NOW };
  const at = buildApprovalSheetModel({
    state: stateFor("pending"),
    biometrics: "available",
    now: NOW,
    armed,
  });
  assert.equal(at.deny.confirm, true);
  assert.equal(at.deny.label, "Confirm deny");
  assert.match(at.liveMessage, /Tap Deny again to confirm/);

  const after = buildApprovalSheetModel({
    state: stateFor("pending"),
    biometrics: "available",
    now: NOW + 1,
    armed,
  });
  assert.equal(after.deny.confirm, false);
  assert.equal(after.deny.label, "Deny");
  assert.equal(after.liveMessage, "Waiting for your decision.");
});

test("expiry disables both actions as soon as under a second remains", () => {
  const expiresAt = "2026-12-19T00:31:00.000Z";
  const deadline = Date.parse(expiresAt);
  const open = (now: number) =>
    buildApprovalSheetModel({
      state: { approval: approval({ expiresAt }), phase: "pending", updatedAt: now },
      biometrics: "available",
      now,
    });

  const oneSecondLeft = open(deadline - 1_000);
  assert.equal(oneSecondLeft.expiryLabel, "1s");
  assert.equal(oneSecondLeft.expired, false);
  assert.equal(oneSecondLeft.approve.disabled, false);

  // formatRemaining floors to whole seconds, so the last <1s reads expired and
  // the sheet disables just before the server deadline. Conservative, not wrong.
  const underOneSecond = open(deadline - 999);
  assert.equal(underOneSecond.expiryLabel, "expired");
  assert.equal(underOneSecond.expired, true);
  assert.equal(underOneSecond.approve.disabled, true);
  assert.equal(underOneSecond.deny.disabled, true);

  const atDeadline = open(deadline);
  assert.equal(atDeadline.expired, true);
  assert.equal(atDeadline.deny.disabled, true);
});

test("a sheet that expires in place blocks the press", async () => {
  const h = createPresenter();
  await h.presenter.open(approval({ expiresAt: "2026-12-19T00:30:30.000Z" }));
  h.advance(31_000);
  assert.equal(h.presenter.press("deny"), "blocked");
  assert.equal(h.requests.length, 0);
});

test("arming one action does not arm the other", async () => {
  const h = createPresenter();
  await h.presenter.open(approval());
  assert.equal(h.presenter.press("approve"), "armed");
  assert.equal(h.presenter.press("deny"), "armed");

  assert.equal((h.host.html.match(/data-confirm="true"/g) ?? []).length, 1);
  assert.match(h.host.html, /data-decision="deny"[^>]*data-confirm="true"/);
  assert.match(h.host.html, />Confirm deny</);
  assert.match(h.host.html, /data-decision="approve"[^>]*>Approve</);
  assert.equal(h.requests.length, 0);
});

test("hostile approval ids cannot break aria wiring", () => {
  const model = buildApprovalSheetModel({
    state: {
      approval: approval({ id: `apr "><script>x</script>` }),
      phase: "pending",
      updatedAt: NOW,
    },
    biometrics: "available",
    now: NOW,
  });
  const html = renderApprovalSheet(model);
  assert.ok(!html.includes("<script>"));
  const labelledBy = /aria-labelledby="([^"]+)"/.exec(html)?.[1];
  const ids = new Set([...html.matchAll(/id="([^"]+)"/g)].map((match) => match[1] as string));
  assert.ok(labelledBy && ids.has(labelledBy));
});

test("declared action target meets both iOS 44pt and Android 48dp", () => {
  const buttonBlock = /\.approval-sheet__button\s*\{([^}]*)\}/.exec(APPROVAL_SHEET_CSS)?.[1] ?? "";
  const declared = /min-height:\s*([\d.]+)rem/.exec(buttonBlock);
  assert.ok(declared, "the sheet declares a minimum target height");
  const heightDp = Number(declared[1]) * 16;
  assert.equal(heightDp, 48, "3rem at the 16px root");

  const actions: A11yNode[] = [
    { id: "approve", role: "button", label: "Approve", widthDp: 144, heightDp },
    { id: "deny", role: "button", label: "Deny", widthDp: 144, heightDp },
  ];
  assert.deepEqual(auditA11y(actions, { minTouchTargetDp: 44 }), []);
  // 48px clears Android's 48dp platform minimum as well as iOS 44pt.
  assert.deepEqual(auditA11y(actions), []);
});

test("a cancelled record opens terminal and never arms", async () => {
  const h = createPresenter();
  await h.presenter.open(approval({ status: "cancelled" }));
  assert.equal(phaseOf(h.host.html), "cancelled");
  assert.match(h.host.html, /<h1[^>]*>run cancelled<\/h1>/);
  assert.match(h.host.html, /data-decision="approve"[^>]*aria-disabled="true"/);
  assert.match(h.host.html, /data-decision="deny"[^>]*aria-disabled="true"/);
  assert.equal(h.presenter.press("approve"), "blocked");
  assert.equal(h.presenter.press("deny"), "blocked");
  assert.equal(h.requests.length, 0);
  assert.doesNotMatch(h.host.html, /data-confirm="true"/);
  assert.match(h.host.html, /<p class="approval-sheet__hint"[^>]*>[^<]*cancelled/);
});
