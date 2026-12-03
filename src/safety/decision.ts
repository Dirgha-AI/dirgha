/**
 * The standard decision vocabulary, and a bridge from Dirgha's verdict strings.
 *
 * `dirgha-enterprise/32-verdict-vocabulary.md` aligns our decisions to Cedar,
 * XACML and Cerbos: four values - `allow`, `deny`, `indeterminate`,
 * `not_applicable` - with XACML's obligations and advice carrying the extra
 * meaning (a `bounded` obligation is what we used to call `CLAMPED`; a
 * `requires_approval` advice is what we used to call `ESCALATE`).
 *
 * The engine still *emits* `ALLOW` / `REFUSE` / `ESCALATE`. Those strings are a
 * persisted database value (`packages/control-plane/src/db/schema.ts`:
 * `CHECK (verdict IN ('ALLOW','REFUSE'))`) and a versioned wire format
 * (`src/safety/lokahi-trace.ts`, schema `dirgha.lokahi-trace.v1`) inside a hash
 * chain, so they cannot be renamed in place without a migration and a trace
 * version bump. The full, measured scope is `33-verdict-refactor-scope.md`.
 *
 * This module touches neither. It maps the current verdicts to the four standard
 * decisions, so a surface that reads the SDK, a receipt or an audit view can
 * present the standard shape today while the engine migration is staged.
 */

/** The four standard decisions (Cedar / XACML 3.0 / Cerbos). */
export type Decision = "allow" | "deny" | "indeterminate" | "not_applicable";

/** A required action attached to a decision (XACML obligation). Composable. */
export type Obligation =
  | { type: "bounded"; limit?: number; unit?: string; consumed?: number; remainder?: number }
  | { type: "condition"; predicate?: string; reads?: readonly string[] };

/** Supplementary information attached to a decision (XACML advice). */
export type Advice = { type: "requires_approval"; approver: string; deadline?: string };

/** The UI label for a result. May be a *display state*, not a decision. */
export type DisplayState =
  | "ALLOW"
  | "CLAMPED"
  | "COND"
  | "DENY"
  | "INDETERMINATE"
  | "NOT APPLICABLE"
  | "ESCALATE";

export interface DecisionResult {
  /** One of the four standard decisions. */
  decision: Decision;
  /** Obligations the decision carries. Empty for a plain allow/deny. */
  obligations: Obligation[];
  /** Advice that travels with the decision and may safely be ignored. */
  advice: Advice[];
  /**
   * The label to show. `CLAMPED`, `COND` and `ESCALATE` are display states: the
   * decision they present is `allow`/`deny` plus an obligation or advice.
   */
  display: DisplayState;
  /** The engine verdict this was derived from, unchanged. */
  source: string;
}

/** Optional detail that carries the extra meaning onto obligations / advice. */
export interface DecisionDetail {
  /** For a `bounded` obligation (the old `CLAMPED`): the limit that applies. */
  bound?: { limit?: number; unit?: string; consumed?: number; remainder?: number };
  /** For a `condition` obligation: the predicate and the attributes it reads. */
  condition?: { predicate?: string; reads?: readonly string[] };
  /** For a `requires_approval` advice (the old `ESCALATE`): who and by when. */
  approver?: string;
  deadline?: string;
}

// `CLAMPED` is a *permission* with a bound, so its decision is `allow`.
// Deny is the deliberate fallback below, so there is no deny set to consult:
// REFUSE / DENY / FORBIDDEN and every unrecognised verdict fail closed to deny.
const ALLOW_VERDICTS = new Set(["ALLOW", "APPROVED", "CLAMPED"]);
const INDETERMINATE_VERDICTS = new Set(["INDETERMINATE", "UNMEASURABLE"]);
const NOT_APPLICABLE_VERDICTS = new Set(["INFO", "NOT_APPLICABLE", "NOT-APPLICABLE", "NA"]);

/**
 * Map a verdict string to one of the four standard decisions.
 *
 * An unrecognised verdict fails closed to `deny`: a gate that cannot name its own
 * decision has not permitted anything.
 */
export function verdictToDecision(verdict: string): Decision {
  const v = verdict.trim().toUpperCase();
  if (ALLOW_VERDICTS.has(v)) return "allow";
  if (INDETERMINATE_VERDICTS.has(v)) return "indeterminate";
  if (NOT_APPLICABLE_VERDICTS.has(v)) return "not_applicable";
  return "deny"; // REFUSE / DENY / FORBIDDEN, and anything unrecognised
}

/**
 * Bridge a verdict to the standard decision shape, attaching the obligation or
 * advice that carries the detail a bare decision cannot.
 *
 * @example
 *   toDecision("ESCALATE", { approver: "human:salik" })
 *   // { decision: "deny", display: "ESCALATE", advice: [{ type: "requires_approval", approver: "human:salik" }], ... }
 */
export function toDecision(verdict: string, detail: DecisionDetail = {}): DecisionResult {
  const v = verdict.trim().toUpperCase();
  const decision = verdictToDecision(v);
  const obligations: Obligation[] = [];
  const advice: Advice[] = [];
  let display: DisplayState;

  if (v === "CLAMPED") {
    obligations.push({ type: "bounded", ...(detail.bound ?? {}) });
    display = "CLAMPED";
  } else if (v === "ESCALATE") {
    advice.push({
      type: "requires_approval",
      approver: detail.approver ?? "unassigned",
      ...(detail.deadline ? { deadline: detail.deadline } : {}),
    });
    display = "ESCALATE";
  } else if (detail.condition) {
    obligations.push({
      type: "condition",
      ...(detail.condition.predicate ? { predicate: detail.condition.predicate } : {}),
      ...(detail.condition.reads ? { reads: detail.condition.reads } : {}),
    });
    display = "COND";
  } else {
    display =
      decision === "allow"
        ? "ALLOW"
        : decision === "indeterminate"
          ? "INDETERMINATE"
          : decision === "not_applicable"
            ? "NOT APPLICABLE"
            : "DENY";
  }

  return { decision, obligations, advice, display, source: verdict };
}
