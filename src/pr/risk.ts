/**
 * pr/risk.ts — deterministic review risk score from changed paths and labels.
 *
 * The score is a pure function of the changed file list and PR labels: no
 * wall-clock, no network, no model call. Paths are classified by an explicit
 * table (auth, payments, PII, infra, migrations, safety) and labels add
 * weight, so the same PR always produces the same tier, score and reasons.
 *
 * Licensed under the Apache License, Version 2.0.
 */

export type RiskTier = 'low' | 'medium' | 'high' | 'very_high';

export const RISK_TIERS: readonly RiskTier[] = ['low', 'medium', 'high', 'very_high'];

export interface RiskPathRule {
  id: string;
  pattern: RegExp;
  weight: number;
  tier: RiskTier;
}

/**
 * First matching rule wins, so the low-risk docs/tests rule sits first:
 * a change that only touches tests or prose stays cheap to review.
 */
export const PR_RISK_PATH_RULES: readonly RiskPathRule[] = [
  { id: 'tests-docs', pattern: /(^docs\/|\.md$|(\/|^)__tests__\/|\.test\.[cm]?[jt]sx?$)/i, weight: 0, tier: 'low' },
  {
    id: 'safety-gate',
    pattern: /(^|\/)(safety\/(policy|.*gate)|lokahi[-_]gate|dirgha-run\/src\/gate|gate\.(py|rs|ts|mjs|js))(\.|\/|$)/i,
    weight: 35,
    tier: 'high',
  },
  { id: 'auth', pattern: /(^|\/)(auth|oauth|identity|sessions?|login|rbac|permissions?)(\/|\.|-|_|$)/i, weight: 30, tier: 'high' },
  { id: 'payments', pattern: /(payments?|billing|checkout|invoices?|wallet|spend|ledger)(\/|\.|-|_|$)/i, weight: 30, tier: 'high' },
  { id: 'secrets', pattern: /(secret|credential|private[-_]?key|keystore|\.pem$|\.key$)/i, weight: 30, tier: 'high' },
  { id: 'pii', pattern: /(^|\/)(pii|privacy|personal[-_]?data|customer[-_]?data)(\/|\.|-|_|$)/i, weight: 25, tier: 'high' },
  { id: 'migrations', pattern: /(\.sql$|(^|\/)migrations?\/|dbplan)/i, weight: 25, tier: 'high' },
  { id: 'infra', pattern: /(^|\/)(infra|deploy|terraform|k8s|helm|ops|\.github\/workflows)(\/|\.|-|_|$)/i, weight: 20, tier: 'high' },
  { id: 'api-contract', pattern: /(^|\/)(contract|routes|openapi)\.(ts|json|ya?ml)$/i, weight: 15, tier: 'medium' },
  {
    id: 'config',
    pattern:
      /(^|\/)(package(-lock)?\.json|tsconfig(\.[^/]+)?\.json|(eslint\.config|vitest\.config)\.[cm]?[jt]s|vitest\.workspace\.(json|[cm]?[jt]s)|\.eslintrc(\.(json|ya?ml|[cm]?js))?|deny\.toml|Cargo\.(toml|lock))$/i,
    weight: 10,
    tier: 'medium',
  },
  { id: 'code', pattern: /./, weight: 2, tier: 'low' },
];

export interface RiskLabelRule {
  id: string;
  pattern: RegExp;
  weight: number;
  /** Minimum tier the label forces, even when the code itself is low risk. */
  tier: RiskTier;
}

export const PR_RISK_LABEL_RULES: readonly RiskLabelRule[] = [
  { id: 'label-risk-very-high', pattern: /^risk[:/]?(critical|very[_-]?high)$/i, weight: 40, tier: 'very_high' },
  { id: 'label-risk-high', pattern: /^risk[:/]?high$/i, weight: 30, tier: 'high' },
  { id: 'label-risk-medium', pattern: /^risk[:/]?medium$/i, weight: 15, tier: 'medium' },
  { id: 'label-risk-low', pattern: /^risk[:/]?low$/i, weight: 0, tier: 'low' },
  { id: 'label-security', pattern: /^(security|auth|payments?|pii|breaking|migration)$/i, weight: 25, tier: 'high' },
];

/** Files changed beyond these thresholds raise the score; they never add tier by themselves. */
export const RISK_SIZE_MEDIUM_LINES = 400;
export const RISK_SIZE_HIGH_LINES = 800;

export interface PrRiskReason {
  kind: 'path' | 'label' | 'size';
  id: string;
  file?: string;
  label?: string;
  weight: number;
  tier: RiskTier;
}

export interface PrRiskScore {
  tier: RiskTier;
  /** 0..100, deterministic. */
  score: number;
  reasons: PrRiskReason[];
}

export interface PrRiskInput {
  files: Array<{ path: string; additions?: number; deletions?: number }>;
  labels?: string[];
}

const TIER_RANK: Record<RiskTier, number> = { low: 0, medium: 1, high: 2, very_high: 3 };

function maxTier(a: RiskTier, b: RiskTier): RiskTier {
  return TIER_RANK[a] >= TIER_RANK[b] ? a : b;
}

function tierFromScore(score: number): RiskTier {
  if (score >= 80) return 'very_high';
  if (score >= 50) return 'high';
  if (score >= 20) return 'medium';
  return 'low';
}

/** Classify one changed path with the risk table. */
export function classifyRiskPath(path: string): RiskPathRule {
  const normalized = path.replace(/\\/g, '/');
  for (const rule of PR_RISK_PATH_RULES) {
    if (rule.pattern.test(normalized)) return rule;
  }
  return PR_RISK_PATH_RULES[PR_RISK_PATH_RULES.length - 1]!;
}

/** Score a PR from its changed paths and labels. Pure and deterministic. */
export function scorePrRisk(input: PrRiskInput): PrRiskScore {
  const reasons: PrRiskReason[] = [];
  let score = 0;
  let tier: RiskTier = 'low';
  let changedLines = 0;

  const files = [...input.files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  for (const file of files) {
    const rule = classifyRiskPath(file.path);
    score += rule.weight;
    tier = maxTier(tier, rule.tier);
    if (rule.id !== 'code' && rule.weight > 0) {
      reasons.push({ kind: 'path', id: rule.id, file: file.path, weight: rule.weight, tier: rule.tier });
    }
    changedLines += (file.additions ?? 0) + (file.deletions ?? 0);
  }

  const labels = [...(input.labels ?? [])].map((label) => label.trim()).filter(Boolean).sort();
  for (const label of labels) {
    const rule = PR_RISK_LABEL_RULES.find((entry) => entry.pattern.test(label));
    if (!rule) continue;
    score += rule.weight;
    tier = maxTier(tier, rule.tier);
    reasons.push({ kind: 'label', id: rule.id, label, weight: rule.weight, tier: rule.tier });
  }

  if (changedLines >= RISK_SIZE_MEDIUM_LINES) {
    const veryLarge = changedLines >= RISK_SIZE_HIGH_LINES;
    const weight = veryLarge ? 20 : 10;
    score += weight;
    tier = maxTier(tier, 'medium');
    reasons.push({ kind: 'size', id: veryLarge ? 'size-xl' : 'size-l', weight, tier: 'medium' });
  }

  score = Math.min(100, score);
  tier = maxTier(tier, tierFromScore(score));
  return { tier, score, reasons };
}

/** Render a one-line risk summary for CLI output. */
export function formatRiskSummary(risk: PrRiskScore): string {
  const parts = risk.reasons.map((reason) =>
    reason.kind === 'path'
      ? `${reason.id}:${reason.file}`
      : reason.kind === 'label'
        ? `${reason.id}:${reason.label}`
        : reason.id,
  );
  return `${risk.tier} (score ${risk.score})${parts.length > 0 ? ` — ${parts.join(', ')}` : ''}`;
}
