/**
 * pr/triage.ts — finding triage states for review artifacts.
 *
 * Every finding carries a triage state: `open` (default), `resolved`,
 * `dismissed` or `acknowledged`. Only open high/critical findings block a
 * merge; the others are recorded in the artifact and the signed receipt so
 * the decision stays auditable. Transitions are validated against a small
 * state machine and never drop a finding.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import {
  ReviewAnnotationError,
  type FindingTriageState,
  type ReviewArtifact,
  type ReviewFinding,
} from './types.js';

export type { FindingTriageState };

export const FINDING_TRIAGE_STATES: readonly FindingTriageState[] = [
  'open',
  'resolved',
  'dismissed',
  'acknowledged',
];

export interface FindingTriageTransition {
  /** Finding id from the artifact, e.g. `F1`. */
  id: string;
  state: FindingTriageState;
}

const ALLOWED_TRANSITIONS: Record<FindingTriageState, readonly FindingTriageState[]> = {
  open: ['open', 'resolved', 'dismissed', 'acknowledged'],
  acknowledged: ['open', 'resolved', 'dismissed', 'acknowledged'],
  resolved: ['open', 'resolved'],
  dismissed: ['open', 'dismissed'],
};

/** True when the finding still blocks a merge: open (or untriaged) and high/critical. */
export function isBlockingFinding(finding: Pick<ReviewFinding, 'severity' | 'triage'>): boolean {
  const state = finding.triage ?? 'open';
  return state === 'open' && (finding.severity === 'high' || finding.severity === 'critical');
}

export function triageStateOf(finding: Pick<ReviewFinding, 'triage'>): FindingTriageState {
  return finding.triage ?? 'open';
}

/** Parse `--triage F1=dismissed,F3=acknowledged` into transitions. */
export function parseTriageSpec(spec: string): FindingTriageTransition[] {
  const transitions: FindingTriageTransition[] = [];
  for (const raw of spec.split(',')) {
    const entry = raw.trim();
    if (!entry) continue;
    const match = /^([^=\s]+)=([a-z]+)$/i.exec(entry);
    if (!match) {
      throw new ReviewAnnotationError(
        `Invalid --triage entry '${entry}'. Use <finding-id>=<${FINDING_TRIAGE_STATES.join('|')}>.`,
      );
    }
    const state = match[2]!.toLowerCase() as FindingTriageState;
    if (!FINDING_TRIAGE_STATES.includes(state)) {
      throw new ReviewAnnotationError(
        `Invalid triage state '${match[2]}' for ${match[1]}; use ${FINDING_TRIAGE_STATES.join(', ')}.`,
      );
    }
    transitions.push({ id: match[1]!, state });
  }
  if (transitions.length === 0) throw new ReviewAnnotationError('--triage requires at least one <id>=<state> entry.');
  return transitions;
}

/**
 * Apply triage transitions to an artifact and return a new artifact with the
 * findings updated and `summary.byTriage` recomputed. Throws when an id is
 * unknown or the transition is not allowed from the current state.
 */
export function applyFindingTriage(
  artifact: ReviewArtifact,
  transitions: readonly FindingTriageTransition[],
): ReviewArtifact {
  if (transitions.length === 0) return artifact;
  const nextFindings = artifact.findings.map((finding) => ({ ...finding }));
  for (const transition of transitions) {
    const finding = nextFindings.find((entry) => entry.id === transition.id);
    if (!finding) {
      throw new ReviewAnnotationError(
        `Unknown finding '${transition.id}'; artifact has ${nextFindings.map((entry) => entry.id).join(', ') || 'none'}.`,
      );
    }
    const current = triageStateOf(finding);
    if (!ALLOWED_TRANSITIONS[current].includes(transition.state)) {
      throw new ReviewAnnotationError(
        `Cannot move finding ${finding.id} from '${current}' to '${transition.state}'.`,
      );
    }
    finding.triage = transition.state;
  }
  return {
    ...artifact,
    findings: nextFindings,
    summary: { ...artifact.summary, byTriage: countTriage(nextFindings) },
  };
}

export function countTriage(
  findings: readonly Pick<ReviewFinding, 'triage'>[],
): Record<FindingTriageState, number> {
  const counts = { open: 0, resolved: 0, dismissed: 0, acknowledged: 0 } as Record<FindingTriageState, number>;
  for (const finding of findings) counts[triageStateOf(finding)] += 1;
  return counts;
}
