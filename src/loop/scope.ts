/**
 * loop/scope.ts — path globs, declared-scope locks, founder-gate paths and
 * blast-radius classification for the autonomous merge pipeline.
 *
 * Pure functions only: the dispatcher, the review guard and the tests share
 * one rule table. `scripts/auto-merge-guard.mjs` mirrors these rules for the
 * GitHub workflow (no build step in CI); keep the two lists in sync.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import {
  DEFAULT_BLAST_RADIUS,
  DEFAULT_LABELS,
  type ChangeClassification,
  type ChangedFile,
  type LoopRiskTier,
  type LoopScope,
} from './types.js';

/** Paths that always require Salik's explicit approval (never auto-merged). */
export const FOUNDER_GATE_PATTERNS: readonly string[] = [
  '.github/workflows/publish*',
  '.github/workflows/desktop-release*',
  '.github/workflows/ci-fast.yml',
  '.github/workflows/ci-heavy.yml',
  '.github/workflows/auto-merge.yml',
  '.github/workflows/review-guard.yml',
  '.github/workflows/drift-gate.yml',
  '.github/workflows/scorecard.yml',
  '.github/workflows/cargo-deny.yml',
  'CODEOWNERS',
  'scripts/auto-merge-guard.mjs',
  'scripts/secret-scan.mjs',
  'scripts/setup-auto-merge.sh',
  'src/merge/**',
  'src/safety/**',
  'crates/lokahi-gate/**',
  'src/auth/**',
  'src/security/**',
  'src/keys/**',
  'src/gateway/audit/**',
  'src/identity/**',
  'src/pay/**',
  'src/spend/**',
  '**/keychain*',
  '**/crypto*',
  'dirgha-web/**',
  'website/**',
  'docs/paper/**',
  'paper/**',
  'submissions/**',
  'grants/**',
];

/** Generated fixtures, lockfiles and evidence that do not count toward blast radius. */
export const GENERATED_FIXTURE_PATTERNS: readonly string[] = [
  'fixtures/**',
  '**/fixtures/**',
  '**/__fixtures__/**',
  '**/__snapshots__/**',
  '**/*.snap',
  '**/*.lock',
  'package-lock.json',
  'Cargo.lock',
  'dist/**',
  'docs/validation/evidence/**',
  'datasets/**',
];

const TEST_PATTERNS: readonly string[] = [
  '**/*.test.*',
  '**/*.spec.*',
  '**/__tests__/**',
  'tests/**',
  'test/**',
];

const LOGIC_ROOTS: readonly string[] = ['src/', 'scripts/', 'bin/', 'crates/', 'packages/', 'desktop/'];

export function normalizePath(path: string): string {
  return path.replace(/\\/g, '/').replace(/^\.\//, '').trim();
}

/** Compile a path glob (`**`, `*`, `?`) to an anchored RegExp. */
export function globToRegExp(glob: string): RegExp {
  const g = normalizePath(glob);
  let re = '';
  for (let i = 0; i < g.length; i++) {
    const c = g[i]!;
    if (c === '*') {
      if (g[i + 1] === '*') {
        if (g[i + 2] === '/') {
          re += '(?:.*/)?';
          i += 2;
        } else {
          re += '.*';
          i += 1;
        }
      } else {
        re += '[^/]*';
      }
    } else if (c === '?') {
      re += '[^/]';
    } else if ('\\^$.|+()[]{}'.includes(c)) {
      re += `\\${c}`;
    } else {
      re += c;
    }
  }
  return new RegExp(`^${re}$`);
}

export function matchesGlob(path: string, glob: string): boolean {
  return globToRegExp(glob).test(normalizePath(path));
}

export function matchesAnyGlob(path: string, globs: readonly string[]): boolean {
  const p = normalizePath(path);
  return globs.some((glob) => globToRegExp(glob).test(p));
}

function globPrefix(glob: string): string[] {
  const parts = normalizePath(glob).split('/');
  const out: string[] = [];
  for (const part of parts) {
    if (/[*?[\]{}]/.test(part)) break;
    out.push(part);
  }
  return out;
}

function isPrefixOf(a: readonly string[], b: readonly string[]): boolean {
  if (a.length > b.length) return false;
  return a.every((segment, index) => segment === b[index]);
}

/**
 * Conservative overlap test: true when two scope globs could match the same
 * path. Disjoint literal prefixes prove independence; everything else is
 * treated as overlapping so two workers never edit the same file.
 */
export function globsOverlap(a: string, b: string): boolean {
  const ga = normalizePath(a);
  const gb = normalizePath(b);
  if (ga === '**' || gb === '**' || ga === '*' || gb === '*') return true;
  const pa = globPrefix(ga);
  const pb = globPrefix(gb);
  if (pa.length === 0 || pb.length === 0) return true;
  return isPrefixOf(pa, pb) || isPrefixOf(pb, pa);
}

export function scopesOverlap(a: readonly string[], b: readonly string[]): boolean {
  if (a.length === 0 || b.length === 0) return true;
  for (const ga of a) {
    for (const gb of b) {
      if (globsOverlap(ga, gb)) return true;
    }
  }
  return false;
}

export function isFounderGatePath(path: string): boolean {
  return matchesAnyGlob(path, FOUNDER_GATE_PATTERNS);
}

export function isGeneratedFixture(path: string): boolean {
  return matchesAnyGlob(path, GENERATED_FIXTURE_PATTERNS);
}

export function isTestPath(path: string): boolean {
  return matchesAnyGlob(path, TEST_PATTERNS);
}

export function isLogicPath(path: string): boolean {
  const p = normalizePath(path);
  if (isTestPath(p) || isGeneratedFixture(p)) return false;
  if (/\.(md|mdx|txt|rst)$/i.test(p)) return false;
  if (p === 'CHANGELOG.md' || p.startsWith('changelog/')) return false;
  return LOGIC_ROOTS.some((root) => p.startsWith(root));
}

/**
 * Detect a version bump in a unified diff: an added or removed `"version"`
 * line in a package.json, or a `version =` line in a Cargo.toml.
 */
export function detectVersionBump(diffText: string | undefined): string[] {
  if (!diffText) return [];
  const hits: string[] = [];
  let currentFile = '';
  for (const raw of diffText.split(/\r?\n/)) {
    const header = /^diff --git a\/(.+?) b\/(.+)$/.exec(raw);
    if (header) {
      currentFile = normalizePath(header[2] ?? header[1] ?? '');
      continue;
    }
    if (!raw.startsWith('+') && !raw.startsWith('-')) continue;
    if (raw.startsWith('+++') || raw.startsWith('---')) continue;
    const line = raw.slice(1);
    if (/(^|\/)package\.json$/.test(currentFile) && /^\s*"version"\s*:/.test(line)) {
      hits.push(`${currentFile}: ${line.trim().slice(0, 80)}`);
    } else if (/(^|\/)Cargo\.toml$/.test(currentFile) && /^\s*version\s*=/.test(line)) {
      hits.push(`${currentFile}: ${line.trim().slice(0, 80)}`);
    }
  }
  return hits;
}

export interface ClassifyOptions {
  diffText?: string;
  maxFiles?: number;
  maxLoc?: number;
}

export function classifyChanges(files: readonly ChangedFile[], options: ClassifyOptions = {}): ChangeClassification {
  const maxFiles = options.maxFiles ?? DEFAULT_BLAST_RADIUS.maxFiles;
  const maxLoc = options.maxLoc ?? DEFAULT_BLAST_RADIUS.maxLoc;
  const changedPaths = files.map((file) => normalizePath(file.path));
  const founderGateReasons: string[] = [];
  for (const path of changedPaths) {
    if (isFounderGatePath(path)) founderGateReasons.push(`founder-gate path: ${path}`);
  }
  for (const hit of detectVersionBump(options.diffText)) {
    founderGateReasons.push(`version bump: ${hit}`);
  }

  let countedFiles = 0;
  let countedLoc = 0;
  for (const file of files) {
    const path = normalizePath(file.path);
    if (isGeneratedFixture(path)) continue;
    countedFiles += 1;
    countedLoc += (file.additions ?? 0) + (file.deletions ?? 0);
  }
  const exceeds = countedFiles > maxFiles || countedLoc > maxLoc;
  if (exceeds) {
    founderGateReasons.push(`blast radius: ${countedFiles} files / ${countedLoc} LOC (limit ${maxFiles} files / ${maxLoc} LOC)`);
  }

  const testsChanged = changedPaths.some((path) => isTestPath(path));
  const logicChanged = changedPaths.some((path) => isLogicPath(path));
  const founderGate = founderGateReasons.length > 0;
  let risk: LoopRiskTier;
  if (founderGate) risk = 'high';
  else if (countedFiles > 5 || countedLoc > 200) risk = 'medium';
  else risk = 'low';

  return {
    founderGate,
    founderGateReasons,
    blastRadius: { files: countedFiles, loc: countedLoc, exceeds },
    risk,
    testsChanged,
    logicChanged,
    testsRequired: logicChanged && !testsChanged,
    changedPaths,
  };
}

/** Parse a `## Scope` section (bullets of globs) from a ticket or PR body. */
export function parseScopeFromText(text: string | undefined): string[] {
  if (!text) return [];
  const lines = text.split(/\r?\n/);
  const out: string[] = [];
  let inSection = false;
  for (const raw of lines) {
    const line = raw.trim();
    if (/^#{1,6}\s*scope\s*:?\s*$/i.test(line) || /^scope\s*:\s*$/i.test(line)) {
      inSection = true;
      continue;
    }
    if (inSection) {
      if (/^#{1,6}\s+/.test(line)) break;
      const bullet = /^(?:[-*+]|\d+[.)])\s+(.+)$/.exec(line);
      if (bullet) {
        const value = bullet[1]!.trim().replace(/^`+|`+$/g, '').trim();
        if (value) out.push(value);
      } else if (line === '') {
        continue;
      } else if (out.length > 0) {
        break;
      }
    }
  }
  return out;
}

export function scopeFromLabels(labels: readonly string[]): string[] {
  const prefix = DEFAULT_LABELS.scopePrefix;
  return labels
    .filter((label) => label.toLowerCase().startsWith(prefix))
    .map((label) => label.slice(prefix.length).trim())
    .filter(Boolean);
}

export function parseRiskFromLabels(labels: readonly string[]): LoopRiskTier | undefined {
  for (const label of labels) {
    const lower = label.toLowerCase();
    if (lower === `${DEFAULT_LABELS.riskPrefix}low`) return 'low';
    if (lower === `${DEFAULT_LABELS.riskPrefix}medium`) return 'medium';
    if (lower === `${DEFAULT_LABELS.riskPrefix}high`) return 'high';
  }
  return undefined;
}

export interface TicketScopeInput {
  labels?: readonly string[];
  description?: string;
}

/** Derive the declared scope, risk tier and auto-merge eligibility of a ticket. */
export function parseTicketScope(input: TicketScopeInput): LoopScope {
  const rawLabels = input.labels ?? [];
  const labels = rawLabels.map((label) => label.toLowerCase());
  const paths = [...new Set([...parseScopeFromText(input.description), ...scopeFromLabels(rawLabels)])];
  const founderGateLabel = labels.includes(DEFAULT_LABELS.founderGate);
  const riskLabel = parseRiskFromLabels(labels);
  const founderGate = founderGateLabel || riskLabel === 'high';
  const risk: LoopRiskTier = founderGate ? 'high' : riskLabel ?? 'medium';
  const autoMerge = labels.includes(DEFAULT_LABELS.autoMerge) && !founderGate;
  return { paths, risk, autoMerge, founderGate };
}
