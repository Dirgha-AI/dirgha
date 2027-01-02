/**
 * What the gate said about one step, and whether the step left a receipt.
 *
 * A tool step's payload carries the same shape `@dirgha/sdk` hands an
 * integrator (`public/src/sdk/types.ts`, `GateDecision`): a `verdict` string,
 * the standard `decision`, a `reason`, an optional `actionDigest` and an
 * optional signed `receipt`. The event payload is an open record, so the
 * fields are read from a few known places rather than assumed to sit at the
 * root — and a step with nothing recorded gets no invented verdict. The four
 * display tones are the ones the roadmap names (ALLOW / CLAMPED / FORBIDDEN /
 * UNMEASURABLE); which words count as a decision is read from the trace
 * drawer's own mapping, so one verdict word is read one way across the app. A
 * verdict spelled another way keeps its own word and takes the tone of the
 * decision it belongs to — including ESCALATE, which asks for a human and is
 * therefore painted as a refusal rather than dropped as unrecognised.
 */

import type { Item } from "../../generated/app-server";
import { isRecord } from "../controlplane/controlPlaneContract";
import {
  shortHash,
  verdictTone as traceVerdictTone,
  type VerdictTone as TraceVerdictTone,
} from "../controlplane/tracePresentation";

/** The four verdict colours a step can carry. */
export type VerdictTone = "allow" | "clamped" | "forbidden" | "unmeasurable";

/** A `bounded` obligation: the limit a CLAMPED permission ran under. */
export interface VerdictBound {
  limit?: number;
  unit?: string;
  consumed?: number;
  remainder?: number;
}

export interface StepVerdict {
  /** The word shown, in capitals: the engine's own label. */
  label: string;
  tone: VerdictTone;
  /** The raw value before normalisation, kept so nothing is laundered. */
  source: string;
  reason: string | null;
  bound: VerdictBound | null;
  /** Whether a human was asked, and what they said. */
  approval:
    | "required"
    | "pending"
    | "approved"
    | "refused"
    | "not_requested"
    | null;
}

/**
 * The receipt a step left, in one of four states a reader can act on:
 * `verified` when the payload carries both a signature and an explicit
 * verification result for it, `signed` when it carries a signature nobody has
 * recorded checking, `recorded` when a reference was left without a signature,
 * and `missing` when the step left no receipt at all. A signature alone is
 * never called verified: nobody in this pane has recomputed anything, and the
 * Verify tab is where that answer comes from. Absence is a state, not an
 * omission: the UI says so rather than leaving the reader to guess.
 */
export type ReceiptState = "recorded" | "signed" | "verified" | "missing";

export interface StepReceipt {
  state: ReceiptState;
  /** The hash or digest that identifies the receipt. */
  ref: string | null;
  signer: string | null;
  method: string | null;
}

export interface StepGovernance {
  verdict: StepVerdict | null;
  receipt: StepReceipt;
}

// A verdict spelled one way keeps its word; only the tone is shared. REFUSE
// and FORBIDDEN are both refusals to the colour, and the word on screen still
// tells them apart until the engine vocabulary collapses (T-164, T-222).
//
// Which words are a decision at all is read from `tracePresentation`, the one
// mapping the trace drawer already uses, so the same word cannot be amber in
// the drawer and invisible in the thread (T-75). This pane only adds the four
// display colours the roadmap names.
const TONES_FOR_TRACE_TONE: Record<TraceVerdictTone, VerdictTone | null> = {
  allow: "allow",
  // A refusal and an escalation both keep the action from running on its own:
  // ESCALATE waits for a human, and that wait is a refusal until one answers.
  // `src/safety/decision.ts` maps ESCALATE to `deny` with a `requires_approval`
  // advice; the word on screen stays ESCALATE, only the colour is shared.
  refuse: "forbidden",
  escalate: "forbidden",
  // The drawer's "not a decision": no tone, so the step says "not recorded"
  // rather than borrowing a colour it did not earn.
  neutral: null,
};

// Words the trace vocabulary does not spell: the bound/clamped family and the
// fail-closed aliases the SDK derives. `FORBIDDEN` is here because the drawer's
// vocabulary names a refusal `REFUSE` while the SDK names it `FORBIDDEN`; listed
// beside the bridge so this pane accepts every spelling it used to — it must
// never accept fewer.
const DECLARED_TONES: Record<string, VerdictTone> = {
  CLAMPED: "clamped",
  BOUNDED: "clamped",
  FORBIDDEN: "forbidden",
  REFUSED: "forbidden",
  DENY: "forbidden",
  DENIED: "forbidden",
  BLOCKED: "forbidden",
  BLOCK: "forbidden",
  UNMEASURABLE: "unmeasurable",
  UNMEASURED: "unmeasurable",
  INDETERMINATE: "unmeasurable",
  UNKNOWN: "unmeasurable",
};

export type KernelGateDecision =
  | "allow"
  | "deny"
  | "escalate"
  | "unmeasurable"
  | "kernel_unavailable";

export interface KernelGateVerdict {
  decision: KernelGateDecision;
  reason: string | null;
  ruleId: string | null;
}

function textField(record: Record<string, unknown>, key: string): string | null {
  const value = record[key];
  return typeof value === "string" && value.length > 0 ? value : null;
}

/**
 * Normalise the kernel `gate/check` result or an approval-carried gate
 * verdict into one decision: allow, deny, escalate or kernel_unavailable.
 */
export function readKernelGate(source: unknown): KernelGateVerdict | null {
  if (!isRecord(source)) {
    return null;
  }
  const error = isRecord(source.error) ? source.error : null;
  if (
    source.code === "kernel_unavailable" ||
    source.kernelUnavailable === true ||
    error?.code === "kernel_unavailable"
  ) {
    return {
      decision: "kernel_unavailable",
      reason:
        textField(source, "message") ??
        textField(error ?? {}, "message") ??
        null,
      ruleId: null,
    };
  }
  const verdict = "verdict" in source ? source.verdict : source;
  if (isRecord(verdict)) {
    if (isRecord(verdict.Allow)) {
      return {
        decision: "allow",
        reason: textField(verdict.Allow, "rule_checked"),
        ruleId: textField(verdict.Allow, "rule_checked"),
      };
    }
    if (isRecord(verdict.Deny)) {
      return {
        decision: "deny",
        reason:
          textField(verdict.Deny, "reason") ??
          textField(verdict.Deny, "rule_id"),
        ruleId: textField(verdict.Deny, "rule_id"),
      };
    }
    if (isRecord(verdict.Ask)) {
      return {
        decision: "escalate",
        reason:
          textField(verdict.Ask, "reason") ?? textField(verdict.Ask, "rule_id"),
        ruleId: textField(verdict.Ask, "rule_id"),
      };
    }
    if (isRecord(verdict.DenyTimeout)) {
      const waited = verdict.DenyTimeout.waited_ms;
      return {
        decision: "escalate",
        reason:
          typeof waited === "number"
            ? `timed out waiting for approval after ${waited} ms`
            : "timed out waiting for approval",
        ruleId: textField(verdict.DenyTimeout, "rule_id"),
      };
    }
    if (isRecord(verdict.DissentFreeze)) {
      const count = verdict.DissentFreeze.dissenting_verifiers;
      return {
        decision: "escalate",
        reason:
          typeof count === "number"
            ? `${count} verifier(s) dissented`
            : "verifier dissent",
        ruleId: null,
      };
    }
  }
  const decision = source.decision;
  if (decision === "gate_check_failed") {
    return {
      decision: "unmeasurable",
      reason: textField(source, "reason"),
      ruleId: textField(source, "ruleId"),
    };
  }
  if (
    decision === "allow" ||
    decision === "deny" ||
    decision === "escalate" ||
    decision === "unmeasurable" ||
    decision === "kernel_unavailable"
  ) {
    return {
      decision,
      reason: textField(source, "reason"),
      ruleId: textField(source, "ruleId"),
    };
  }
  return null;
}

/** The tone a verdict string belongs to, or null when it is not a decision. */
export function verdictTone(verdict: string): VerdictTone | null {
  const key = verdict.trim().toUpperCase().replace(/[\s-]+/g, "_");
  const declared = DECLARED_TONES[key];
  if (declared) return declared;
  return TONES_FOR_TRACE_TONE[traceVerdictTone(key)];
}

/** The word shown for a verdict: the engine's own, tidied to capitals. */
export function verdictLabel(verdict: string): string {
  return verdict.trim().toUpperCase().replace(/_+/g, " ");
}

/** How restrictive a verdict is, for summarising a bundle. */
export function verdictSeverity(tone: VerdictTone | null): number {
  switch (tone) {
    case "forbidden":
      return 3;
    case "unmeasurable":
      return 2;
    case "clamped":
      return 1;
    case "allow":
      return 0;
    default:
      return -1;
  }
}

/** A CLAMPED permission's limit, as one line: "limit 5 rows · 2 used · 3 left". */
export function formatBound(bound: VerdictBound): string | null {
  const parts: string[] = [];
  if (typeof bound.limit === "number") {
    parts.push(
      bound.unit ? `limit ${bound.limit} ${bound.unit}` : `limit ${bound.limit}`,
    );
  }
  if (typeof bound.consumed === "number") parts.push(`${bound.consumed} used`);
  if (typeof bound.remainder === "number") parts.push(`${bound.remainder} left`);
  return parts.length ? parts.join(" · ") : null;
}

// The verdict words that refuse outright, as opposed to escalating: the tool
// did not run and no human was asked. ESCALATE is deliberately absent — it
// waits for a person, and only becomes a refusal when that person (or the
// approval window) says no, which is the `approval: "refused"` case below.
const REFUSAL_LABELS = new Set([
  "FORBIDDEN",
  "REFUSE",
  "REFUSED",
  "DENY",
  "DENIED",
  "BLOCK",
  "BLOCKED",
]);

/**
 * Whether this verdict is a refusal: its own first-class outcome, rendered as
 * refused rather than as a generic failure. A refusal word on the forbidden
 * tone counts, and so does an escalation a human refused — `approval:
 * "refused"` — because in both cases the action was stopped by the gate.
 */
export function isRefusalVerdict(verdict: StepVerdict): boolean {
  if (verdict.approval === "refused") return true;
  return verdict.tone === "forbidden" && REFUSAL_LABELS.has(verdict.label);
}

// Steps the gate stands in front of: a command, a tool call, and the file
// change it produced. Reasoning, plans and messages are not actions; a test
// result is the outcome of a command that is already shown as its own step.
const GATED_STEP_KINDS = new Set<Item["kind"]>([
  "command_execution",
  "tool_call",
  "file_change",
  "diff",
]);

export function isGatedStep(item: Item): boolean {
  return GATED_STEP_KINDS.has(item.kind);
}

// Where a nested gate record is looked for, in order. The SDK puts its fields
// on the decision itself; a daemon may group them under one of these.
const GATE_RECORDS = ["gate", "lokahi", "policy", "decision"] as const;

function candidateRecord(
  source: Record<string, unknown>,
): Record<string, unknown> | null {
  for (const key of GATE_RECORDS) {
    const value = source[key];
    if (isRecord(value)) return value;
  }
  return null;
}

function stringField(
  record: Record<string, unknown>,
  keys: readonly string[],
): string | null {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return null;
}

function numberField(
  record: Record<string, unknown>,
  key: string,
): number | undefined {
  const value = record[key];
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function readBound(record: Record<string, unknown>): VerdictBound | null {
  const raw = record.bound;
  if (!isRecord(raw)) return null;
  const bound: VerdictBound = {
    limit: numberField(raw, "limit"),
    consumed: numberField(raw, "consumed"),
    remainder: numberField(raw, "remainder"),
    unit: stringField(raw, ["unit"]) ?? undefined,
  };
  return bound.limit === undefined &&
    bound.consumed === undefined &&
    bound.remainder === undefined &&
    bound.unit === undefined
    ? null
    : bound;
}

function readApproval(
  record: Record<string, unknown>,
): StepVerdict["approval"] {
  const status = stringField(record, ["approvalStatus", "approval"]);
  switch (status) {
    case "required":
    case "pending":
    case "approved":
    case "refused":
    case "not_requested":
      return status;
  }
  return record.requiresApproval === true ? "required" : null;
}

function readVerdict(record: Record<string, unknown>): StepVerdict | null {
  const source = stringField(record, ["verdict", "decision"]);
  if (!source) return null;
  const tone = verdictTone(source);
  if (!tone) return null;
  return {
    label: verdictLabel(source),
    tone,
    source,
    reason: stringField(record, ["reason", "justification"]),
    bound: readBound(record),
    approval: readApproval(record),
  };
}

/**
 * Whether a record states, in so many words, that this receipt was verified:
 * a `verified` / `verificationValid` / `isVerified` flag, or a nested
 * `verification` result saying it held. Presence of a signature is not enough
 * — that is `signed`, a claim nobody here has checked.
 */
function receiptVerified(record: Record<string, unknown>): boolean {
  if (
    record.verified === true ||
    record.verificationValid === true ||
    record.isVerified === true
  ) {
    return true;
  }
  const nested = record.verification;
  if (!isRecord(nested)) return false;
  return (
    nested.valid === true ||
    nested.verified === true ||
    nested.status === "verified"
  );
}

function receiptSignature(record: Record<string, unknown>): string | null {
  const raw = record.signature;
  if (typeof raw === "string" && raw.trim()) return raw.trim();
  if (isRecord(raw)) {
    const value = raw.value;
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return stringField(record, ["signatureValue", "sig", "proof"]);
}

function receiptFromRecord(
  record: Record<string, unknown>,
  verified: boolean,
): StepReceipt {
  const signature = receiptSignature(record);
  const ref = stringField(record, [
    "hash",
    "digest",
    "receiptHash",
    "ledgerHash",
    "id",
    "receiptId",
  ]);
  const signatureRecord = isRecord(record.signature) ? record.signature : null;
  return {
    // Verified needs both halves: a signature to check and a recorded answer
    // saying the check was done and held. A "verified" flag on an unsigned
    // reference is still only a recorded reference.
    state: signature ? (verified ? "verified" : "signed") : "recorded",
    ref,
    signer:
      stringField(record, [
        "signer",
        "signerFingerprint",
        "signerKeyFingerprint",
        "keyId",
        "publicKeyFingerprint",
        "issuer",
      ]) ??
      (signatureRecord ? stringField(signatureRecord, ["kid"]) : null),
    method:
      stringField(record, ["algorithm", "alg"]) ??
      (signatureRecord ? stringField(signatureRecord, ["alg"]) : null) ??
      stringField(record, ["schema", "schemaVersion", "type"]),
  };
}

function readReceipt(
  payload: Record<string, unknown>,
  gate: Record<string, unknown> | null,
): StepReceipt {
  const raw = payload.receipt ?? gate?.receipt;
  if (typeof raw === "string" && raw.trim()) {
    return { state: "recorded", ref: raw.trim(), signer: null, method: null };
  }
  if (isRecord(raw)) {
    // The verification answer may sit on the receipt itself or beside it in
    // the gate record that carried it.
    const verified =
      receiptVerified(raw) || (gate ? receiptVerified(gate) : false);
    return receiptFromRecord(raw, verified);
  }
  // Older payloads record only the reference: still a receipt, not one this
  // pane can call signed.
  const loose = stringField(payload, ["receiptHash", "receiptId", "receiptDigest"]);
  if (loose) return { state: "recorded", ref: loose, signer: null, method: null };
  return { state: "missing", ref: null, signer: null, method: null };
}

/**
 * The gate decision and receipt a step carries, or null for a step no gate
 * stands in front of. A gated step with nothing recorded returns the shape
 * with `verdict: null`, so the caller can say "not recorded" rather than
 * treating the silence as an allow.
 */
export function stepGovernance(item: Item): StepGovernance | null {
  if (!isGatedStep(item)) return null;
  const payload = item.payload;
  const nested = candidateRecord(payload);
  const verdict =
    readVerdict(payload) ?? (nested ? readVerdict(nested) : null);
  return { verdict, receipt: readReceipt(payload, nested) };
}

/** The receipt a step left none of: absence stated, never implied. */
export const MISSING_RECEIPT: StepReceipt = {
  state: "missing",
  ref: null,
  signer: null,
  method: null,
};

// How much a receipt state can be leaned on, for summarising a whole Turn:
// a recorded check beats a bare signature, which beats an unsigned reference.
const RECEIPT_RANK: Record<ReceiptState, number> = {
  missing: 0,
  recorded: 1,
  signed: 2,
  verified: 3,
};

/**
 * The gate decision for a whole Turn, read from the steps the gate stood in
 * front of in that Turn. The most restrictive verdict wins — one FORBIDDEN
 * step makes the Turn's plan forbidden, whatever the allows around it said —
 * and the receipt kept is the strongest any of those steps left. A Turn with
 * no gated steps, or gated steps that recorded no verdict, keeps
 * `verdict: null` and a missing receipt rather than borrowing an allow.
 * Steps from other Turns never leak in.
 */
export function turnGovernance(
  items: readonly Item[],
  turnId: string,
): StepGovernance {
  let verdict: StepVerdict | null = null;
  let receipt: StepReceipt = MISSING_RECEIPT;
  for (const item of items) {
    if (item.turnId !== turnId) continue;
    const governance = stepGovernance(item);
    if (!governance) continue;
    if (
      governance.verdict &&
      (!verdict ||
        verdictSeverity(governance.verdict.tone) >
          verdictSeverity(verdict.tone))
    ) {
      verdict = governance.verdict;
    }
    if (RECEIPT_RANK[governance.receipt.state] > RECEIPT_RANK[receipt.state]) {
      receipt = governance.receipt;
    }
  }
  return { verdict, receipt };
}

/** A receipt's reference, short enough to sit in a dense row. */
export function receiptRef(receipt: StepReceipt): string | null {
  return receipt.ref ? shortHash(receipt.ref) : null;
}
