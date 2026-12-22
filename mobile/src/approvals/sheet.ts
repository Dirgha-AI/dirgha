/**
 * Approval sheet: view model, accessible markup, and the two-step confirm.
 *
 * The sheet is presentation only. It renders a `role="dialog"` with labelled
 * title and summary, a polite live region for state changes, and two buttons
 * kept in the DOM (aria-disabled, never removed) so a screen reader can reach
 * the reason an action is unavailable. Everything is fluid down to 320px:
 * no fixed widths, wrapping actions, 48px touch targets.
 *
 * Both approve and deny need a second tap (confirm). The first tap only arms
 * the button for a short window; approve additionally goes through the
 * biometric step-up inside the round-trip.
 */

import type { BiometricAvailability, BiometricGate } from "./biometrics.ts";
import type { ApprovalPhase, ApprovalRoundTrip, ApprovalState } from "./decide.ts";
import type { ApprovalDecision, ApprovalSummary, Clock } from "./types.ts";
import { systemClock } from "./types.ts";

export interface ArmedDecision {
  decision: ApprovalDecision;
  expiresAt: number;
}

export interface SheetActionModel {
  decision: ApprovalDecision;
  label: string;
  disabled: boolean;
  busy: boolean;
  confirm: boolean;
}

export interface ApprovalSheetModel {
  approvalId: string;
  phase: ApprovalPhase;
  title: string;
  summary: string;
  expiryLabel: string;
  expired: boolean;
  /** Terminal withdrawal: no decision can be offered, only the state. */
  cancelled: boolean;
  liveMessage: string;
  tone: "info" | "success" | "warning" | "error";
  approve: SheetActionModel;
  deny: SheetActionModel;
  biometricHint: string;
  canDismiss: boolean;
}

export interface ApprovalSheetInput {
  state: ApprovalState;
  biometrics: BiometricAvailability;
  now: number;
  armed?: ArmedDecision;
}

const BUSY_PHASES: readonly ApprovalPhase[] = ["submitting", "awaiting_ack"];
const TERMINAL_PHASES: readonly ApprovalPhase[] = ["acked", "expired", "cancelled"];
const CANCELLED_HINT = "This approval was cancelled, so there is nothing to decide.";

export function formatRemaining(expiresAt: string, now: number): string {
  const at = Date.parse(expiresAt);
  if (Number.isNaN(at)) return "expired";
  const seconds = Math.max(0, Math.floor((at - now) / 1000));
  if (seconds === 0) return "expired";
  const minutes = Math.floor(seconds / 60);
  const rest = seconds % 60;
  return minutes > 0 ? `${minutes}m ${String(rest).padStart(2, "0")}s` : `${rest}s`;
}

function titleFor(state: ApprovalState): string {
  const { approval, phase } = state;
  if (phase === "expired") return `${approval.action} expired`;
  if (phase === "cancelled" || approval.status === "cancelled") return `${approval.action} cancelled`;
  if (approval.status === "approved") return `${approval.action} approved`;
  if (approval.status === "refused") return `${approval.action} denied`;
  return `${approval.action} needs approval`;
}

function summaryFor(approval: ApprovalSummary): string {
  const parts = [approval.tool, approval.target];
  if (approval.runId) parts.push(`run ${approval.runId}`);
  return parts.join(" · ");
}

function toneFor(phase: ApprovalPhase): ApprovalSheetModel["tone"] {
  switch (phase) {
    case "acked":
      return "success";
    case "expired":
    case "unauthorized":
    case "failed":
      return "error";
    case "cancelled":
      return "warning";
    case "conflict":
    case "queued":
      return "warning";
    default:
      return "info";
  }
}

function defaultMessage(phase: ApprovalPhase): string {
  switch (phase) {
    case "pending":
      return "Waiting for your decision.";
    case "step_up":
      return "Confirm with device verification.";
    case "submitting":
      return "Sending…";
    case "awaiting_ack":
      return "Sent. Waiting for the agent to acknowledge…";
    case "acked":
      return "Decision acknowledged.";
    case "queued":
      return "Queued until you are back online.";
    case "conflict":
      return "This approval changed elsewhere. Review the latest state.";
    case "expired":
      return "This approval expired. Nothing was decided.";
    case "cancelled":
      return "This approval was cancelled. Nothing was decided.";
    case "unauthorized":
      return "Sign in again to decide this approval.";
    case "failed":
      return "The decision did not go through.";
  }
}

function biometricHintFor(availability: BiometricAvailability): string {
  switch (availability) {
    case "available":
      return "Approving requires device verification.";
    case "unavailable":
      return "Device verification is unavailable; you can deny but not approve.";
    case "not_enrolled":
      return "No biometric is enrolled; you can deny but not approve.";
    case "locked_out":
      return "Biometrics are locked out; unlock the device or deny.";
    case "denied":
      return "Device verification is turned off for this app; you can deny but not approve.";
  }
}

export function buildApprovalSheetModel(input: ApprovalSheetInput): ApprovalSheetModel {
  const { state, biometrics, now } = input;
  const { approval, phase } = state;
  const armedActive =
    input.armed !== undefined && input.armed.expiresAt >= now ? input.armed : undefined;
  const busy = BUSY_PHASES.includes(phase);
  const terminal = TERMINAL_PHASES.includes(phase);
  const cancelled = phase === "cancelled" || approval.status === "cancelled";
  const pending = approval.status === "pending" && phase !== "expired" && !cancelled;
  const expired = phase === "expired" || formatRemaining(approval.expiresAt, now) === "expired";

  const baseDisabled = !pending || busy || terminal || expired;
  const approveDisabled = baseDisabled || biometrics !== "available";
  const denyDisabled = baseDisabled;

  const decideLabel = (decision: ApprovalDecision): string => {
    const verb = decision === "approve" ? "Approve" : "Deny";
    if (armedActive?.decision === decision) return `Confirm ${verb.toLowerCase()}`;
    if (decision === "approve" && approval.status === "approved") return "Approved";
    if (decision === "deny" && approval.status === "refused") return "Denied";
    return verb;
  };

  const liveMessage = armedActive
    ? `Tap ${armedActive.decision === "approve" ? "Approve" : "Deny"} again to confirm.`
    : (state.message ?? defaultMessage(phase));

  return {
    approvalId: approval.id,
    phase,
    title: titleFor(state),
    summary: summaryFor(approval),
    expiryLabel: formatRemaining(approval.expiresAt, now),
    expired,
    cancelled,
    liveMessage,
    tone: toneFor(phase),
    approve: {
      decision: "approve",
      label: decideLabel("approve"),
      disabled: approveDisabled,
      busy: busy && state.decision === "approve",
      confirm: armedActive?.decision === "approve",
    },
    deny: {
      decision: "deny",
      label: decideLabel("deny"),
      disabled: denyDisabled,
      busy: busy && state.decision === "deny",
      confirm: armedActive?.decision === "deny",
    },
    biometricHint: cancelled ? CANCELLED_HINT : biometricHintFor(biometrics),
    canDismiss: !busy,
  };
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function safeId(value: string): string {
  return value.replace(/[^A-Za-z0-9_-]/g, "-");
}

function renderButton(action: SheetActionModel, describedBy: string): string {
  const attributes = [
    `type="button"`,
    `class="approval-sheet__button approval-sheet__button--${action.decision}"`,
    `data-decision="${action.decision}"`,
    `aria-disabled="${action.disabled ? "true" : "false"}"`,
    `aria-describedby="${describedBy}"`,
    action.busy ? `aria-busy="true"` : "",
    action.confirm ? `data-confirm="true"` : "",
  ]
    .filter((attribute) => attribute.length > 0)
    .join(" ");
  return `<button ${attributes}>${escapeHtml(action.label)}</button>`;
}

export function renderApprovalSheet(model: ApprovalSheetModel): string {
  const id = safeId(model.approvalId);
  const titleId = `approval-title-${id}`;
  const summaryId = `approval-summary-${id}`;
  const hintId = `approval-hint-${id}`;

  return [
    `<section class="approval-sheet" role="dialog" aria-modal="true" aria-labelledby="${titleId}" aria-describedby="${summaryId}" tabindex="-1" data-approval-id="${escapeHtml(model.approvalId)}" data-phase="${model.phase}">`,
    `  <header class="approval-sheet__header">`,
    `    <p class="approval-sheet__eyebrow">Approval</p>`,
    `    <h1 class="approval-sheet__title" id="${titleId}">${escapeHtml(model.title)}</h1>`,
    `    <p class="approval-sheet__summary" id="${summaryId}">${escapeHtml(model.summary)}</p>`,
    `  </header>`,
    model.cancelled
      ? `  <p class="approval-sheet__expiry" data-expired="false" data-cancelled="true">Cancelled before a decision.</p>`
      : `  <p class="approval-sheet__expiry" data-expired="${model.expired ? "true" : "false"}">Expires in <span data-testid="expiry">${escapeHtml(model.expiryLabel)}</span></p>`,
    `  <p class="approval-sheet__status approval-sheet__status--${model.tone}" role="status" aria-live="polite" aria-atomic="true">${escapeHtml(model.liveMessage)}</p>`,
    `  <div class="approval-sheet__actions" role="group" aria-label="Approval actions">`,
    `    ${renderButton(model.deny, hintId)}`,
    `    ${renderButton(model.approve, hintId)}`,
    `  </div>`,
    `  <p class="approval-sheet__hint" id="${hintId}">${escapeHtml(model.biometricHint)}</p>`,
    `</section>`,
  ].join("\n");
}

/**
 * 320px-first styling for the sheet. Kept next to the markup so the layout
 * contract is testable without a browser: fluid width, wrapping actions,
 * 48px targets, no fixed width above the smallest phone.
 */
export const APPROVAL_SHEET_CSS = `
.approval-sheet {
  box-sizing: border-box;
  width: 100%;
  max-width: 32rem;
  margin: 0 auto;
  padding: 1rem;
  border-radius: 1rem;
  background: #f5f2eb;
  color: #1f1c17;
}
.approval-sheet *,
.approval-sheet *::before,
.approval-sheet *::after { box-sizing: inherit; }
.approval-sheet__eyebrow {
  margin: 0 0 0.25rem;
  font-size: 0.75rem;
  letter-spacing: 0.08em;
  text-transform: uppercase;
  opacity: 0.7;
}
.approval-sheet__title { margin: 0 0 0.25rem; font-size: 1.25rem; line-height: 1.25; overflow-wrap: anywhere; }
.approval-sheet__summary { margin: 0; overflow-wrap: anywhere; }
.approval-sheet__expiry { margin: 0.75rem 0 0.25rem; font-variant-numeric: tabular-nums; }
.approval-sheet__expiry[data-expired="true"] { font-weight: 600; }
.approval-sheet__status { min-height: 1.5rem; margin: 0.25rem 0 0.75rem; overflow-wrap: anywhere; }
.approval-sheet__status--error { font-weight: 600; }
.approval-sheet__actions { display: flex; flex-wrap: wrap; gap: 0.75rem; }
.approval-sheet__button {
  flex: 1 1 9rem;
  min-width: 0;
  min-height: 3rem;
  padding: 0.75rem 1rem;
  border-radius: 0.75rem;
  border: 1px solid currentColor;
  font: inherit;
}
.approval-sheet__button[aria-disabled="true"] { opacity: 0.55; }
.approval-sheet__button[data-confirm="true"] { font-weight: 700; }
.approval-sheet__button--approve { background: #1f1c17; color: #f5f2eb; }
.approval-sheet__hint { margin: 0.75rem 0 0; font-size: 0.875rem; overflow-wrap: anywhere; }
@media (max-width: 360px) {
  .approval-sheet { padding: 0.75rem; }
  .approval-sheet__actions { flex-direction: column; }
  .approval-sheet__button { flex-basis: auto; width: 100%; }
}
@media (prefers-reduced-motion: reduce) {
  .approval-sheet { transition: none; }
}
`.trim();

export interface ApprovalSheetHost {
  setHtml(html: string): void;
  focus(selector: string): void;
}

export interface ApprovalSheetPresenterOptions {
  roundTrip: ApprovalRoundTrip;
  biometrics: BiometricGate;
  host: ApprovalSheetHost;
  clock?: Clock;
  confirmWindowMs?: number;
}

/**
 * Mounts the sheet over a round-trip: re-renders on every state change and
 * owns the two-step confirm. A confirm press hands the decision to the
 * round-trip; a blocked press changes nothing.
 */
export class ApprovalSheetPresenter {
  private readonly roundTrip: ApprovalRoundTrip;
  private readonly biometrics: BiometricGate;
  private readonly host: ApprovalSheetHost;
  private readonly clock: Clock;
  private readonly confirmWindowMs: number;
  private armed: ArmedDecision | undefined;
  private availability: BiometricAvailability = "unavailable";
  private unsubscribe: (() => void) | undefined;

  constructor(options: ApprovalSheetPresenterOptions) {
    this.roundTrip = options.roundTrip;
    this.biometrics = options.biometrics;
    this.host = options.host;
    this.clock = options.clock ?? systemClock;
    this.confirmWindowMs = options.confirmWindowMs ?? 5_000;
  }

  async open(approval: ApprovalSummary): Promise<void> {
    this.availability = await this.biometrics.availability();
    this.armed = undefined;
    this.unsubscribe?.();
    this.unsubscribe = this.roundTrip.subscribe(() => this.render());
    this.roundTrip.open(approval);
    this.render();
    this.host.focus(".approval-sheet");
  }

  press(decision: ApprovalDecision): "armed" | "submitted" | "blocked" {
    const state = this.roundTrip.view();
    if (!state) return "blocked";
    const now = this.clock.now();
    const model = buildApprovalSheetModel({
      state,
      biometrics: this.availability,
      now,
      armed: this.armed,
    });
    const action = decision === "approve" ? model.approve : model.deny;
    if (action.disabled) {
      this.render();
      return "blocked";
    }

    if (this.armed?.decision === decision && this.armed.expiresAt >= now) {
      this.armed = undefined;
      void this.roundTrip.decide(decision);
      this.render();
      return "submitted";
    }

    this.armed = { decision, expiresAt: now + this.confirmWindowMs };
    this.render();
    return "armed";
  }

  cancel(): void {
    this.armed = undefined;
    this.render();
  }

  render(): void {
    const state = this.roundTrip.view();
    if (!state) return;
    const now = this.clock.now();
    if (this.armed && this.armed.expiresAt < now) this.armed = undefined;
    this.host.setHtml(
      renderApprovalSheet(
        buildApprovalSheetModel({
          state,
          biometrics: this.availability,
          now,
          armed: this.armed,
        }),
      ),
    );
  }

  close(): void {
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    this.armed = undefined;
  }
}
