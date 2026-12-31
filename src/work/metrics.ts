/**
 * work/metrics.ts — Dirgha loop metrics computed from local work items,
 * activity and the workspace evidence ledger.
 *
 * Every metric is derived from data already on disk:
 *   - `.dirgha/work/items.json`     work items (createdAt, completedAt, status,
 *                                   comments, optional PR links)
 *   - `.dirgha/work/activity.jsonl` append-only activity log (PR links)
 *   - the workspace evidence ledger  signed `pr.review`, `pr.merge.decision`
 *                                   and `pr.dossier` receipts
 *   - `.dirgha/receipts/*.json`      receipt files written by
 *                                   `pr review --receipt-out`,
 *                                   `merge check --out` and
 *                                   `pr receipt create --out`
 *   - extra `--receipts <file|dir>` paths supplied by the caller
 *
 * The module is pure: callers inject the clock, items, activity and receipts.
 * `collectWorkMetrics` is the only file-reading entry point and treats every
 * missing, malformed or torn file as empty input instead of throwing.
 * Receipts from different sources are deduplicated by payload digest so the
 * same receipt present in the ledger and in a file is counted once.
 *
 * Only signed receipts count: a canonical `dirgha.receipt/v1` record with a
 * non-empty signature (or an envelope carrying one). Unsigned payloads in the
 * ledger are ignored.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { readFile, readdir, stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { evidenceLedgerPath } from '../evidence/ledger.js';
import {
  PR_DOSSIER_SCHEMA,
  PR_MERGE_DECISION_SCHEMA,
  PR_REVIEW_RECEIPT_SCHEMA,
} from '../pr/receipt.js';
import { payloadSha256 } from '../receipts/canonical.js';
import { LOCAL_ACTIVITY_FILE, LOCAL_WORK_FILE } from './local-provider.js';
import type { WorkActivityEntry, WorkItem, WorkItemStatus } from './types.js';

export const WORK_METRICS_SCHEMA = 'dirgha.work-metrics.v1' as const;

const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;

export interface WorkMetricsWindow {
  /** ISO start of the reporting window, or null when all-time. */
  since: string | null;
  /** ISO end of the reporting window (the evaluation clock). */
  until: string;
  days: number;
  weeks: number;
}

export interface WorkMetricsMedian {
  medianHours: number | null;
  samples: number;
}

export interface WorkMetricsTotals {
  /** Items in the reporting window. */
  items: number;
  /** Items in `in_progress` or `in_review` now (all items, independent of --since). */
  wip: number;
  /** Items completed inside the window. */
  completed: number;
  /** Completed items per week across the window (weeks clamped to at least 1). */
  throughput: number;
  issueToPrTime: WorkMetricsMedian;
  prCycleTime: WorkMetricsMedian;
  mergedPrs: number;
  coveredMergedPrs: number;
  /** Percentage of merged PRs with a signed merge decision and a review receipt. */
  receiptCoverage: number;
  /** Signed review receipts issued inside the window. */
  reviewReceipts: number;
  findingsFixed: number;
  /** Sum of cost_usd across review receipts in the window (USD). */
  reviewCostUsd: number;
  /** reviewCostUsd divided by merged PRs in the window (USD). */
  costPerMergedPr: number;
}

export interface WorkItemMetrics {
  id: string;
  externalId: string;
  title: string;
  status: WorkItemStatus;
  createdAt: string | null;
  completedAt: string | null;
  pr: string | null;
  firstPrAt: string | null;
  issueToPrHours: number | null;
  prCycleHours: number | null;
  merged: boolean;
  hasReviewReceipt: boolean;
  hasMergeDecisionReceipt: boolean;
  findingsFixed: number;
  costUsd: number;
}

export interface WorkMetricsReport {
  window: WorkMetricsWindow;
  totals: WorkMetricsTotals;
  items: WorkItemMetrics[];
}

export interface WorkMetricsInput {
  items?: readonly WorkItem[];
  activity?: readonly WorkActivityEntry[];
  receipts?: readonly unknown[];
  /** ISO date/time, Date, epoch ms, or null for all-time. */
  since?: string | Date | number | null;
  /** Injectable clock: Date, ISO string, epoch ms, or a function returning a Date. */
  now?: Date | string | number | (() => Date);
}

export interface WorkMetricsLoadOptions extends WorkMetricsInput {
  cwd: string;
  itemsFile?: string;
  activityFile?: string;
  ledgerPath?: string;
  /** Extra signed receipt files or directories to ingest (repeatable CLI `--receipts`). */
  receiptPaths?: readonly string[];
  /** Auto-read `<cwd>/.dirgha/receipts` when present (default true). */
  readDefaultReceipts?: boolean;
}

type PrReceiptKind = 'pr.review' | 'pr.merge.decision' | 'pr.dossier';

interface PrRef {
  repo?: string;
  number?: number;
  url?: string;
}

interface PrReviewRecord {
  kind: 'pr.review';
  signed: boolean;
  issuedAt: string;
  issuedAtMs: number;
  repo?: string;
  prRef?: PrRef;
  headSha?: string;
  workItemRefs: Set<string>;
  findingsTotal: number;
  findingsOpenHigh: number;
  explicitFixed?: number;
  costUsd: number;
  payloadSha256: string;
}

interface PrMergeRecord {
  kind: 'pr.merge.decision';
  signed: boolean;
  issuedAt: string;
  issuedAtMs: number;
  repo?: string;
  ref: PrRef;
  verdict: string;
  headSha?: string;
  reviewReceiptSha256?: string;
  reviewArtifactSha256?: string;
  openedAtMs: number | null;
  mergedAtMs: number | null;
  workItemRefs: Set<string>;
  payloadSha256: string;
}

interface PrDossierRecord {
  kind: 'pr.dossier';
  signed: boolean;
  issuedAt: string;
  issuedAtMs: number;
  repo?: string;
  ref: PrRef;
  verdict: string;
  headSha?: string;
  reviewReceiptSha256?: string;
  mergeDecisionReceiptSha256?: string;
  workItemRefs: Set<string>;
  payloadSha256: string;
}

interface ParsedReceipts {
  reviews: PrReviewRecord[];
  merges: PrMergeRecord[];
  dossiers: PrDossierRecord[];
}

interface PrLink {
  ref: PrRef;
  atMs: number | null;
  at: string | null;
}

interface ItemContext {
  item: WorkItem;
  keys: Set<string>;
  links: PrLink[];
  firstLink?: PrLink;
  firstTimedLink?: PrLink;
  createdMs: number | null;
  completedMs: number | null;
  completionMs: number | null;
  activityMs: number[];
}

interface FindingsFixedEvent {
  atMs: number;
  count: number;
  workItemRefs: Set<string>;
  prRefs: PrRef[];
}

interface MergedPrEntry {
  refs: PrRef[];
  merges: PrMergeRecord[];
  items: WorkItem[];
  itemRefs: Set<string>;
}

function round(value: number, digits: number): number {
  if (!Number.isFinite(value)) return 0;
  const factor = 10 ** digits;
  return Math.round((value + Number.EPSILON) * factor) / factor;
}

const round2 = (value: number): number => round(value, 2);
const round4 = (value: number): number => round(value, 4);

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;
}

function asNumber(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

function parseTimeMs(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (value instanceof Date) {
    const ms = value.getTime();
    return Number.isNaN(ms) ? null : ms;
  }
  if (typeof value === 'string' && value.trim() !== '') {
    const ms = Date.parse(value);
    return Number.isNaN(ms) ? null : ms;
  }
  return null;
}

function isoOrNull(ms: number | null): string | null {
  return ms === null ? null : new Date(ms).toISOString();
}

function median(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[mid]!;
  return (sorted[mid - 1]! + sorted[mid]!) / 2;
}

function setsIntersect(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  if (a.size === 0 || b.size === 0) return false;
  for (const value of a) if (b.has(value)) return true;
  return false;
}

function normalizeItemRef(value: string): string {
  return value.trim().replace(/^(local|linear|github|gitlab):/i, '').toLowerCase();
}

function itemRefKeys(item: Pick<WorkItem, 'id' | 'externalId'>): Set<string> {
  const keys = new Set<string>();
  if (typeof item.id === 'string' && item.id.trim()) keys.add(normalizeItemRef(item.id));
  if (typeof item.externalId === 'string' && item.externalId.trim()) keys.add(normalizeItemRef(item.externalId));
  return keys;
}

const URL_PR_RE = /(?:https?:\/\/)?(?:www\.)?github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/pull\/(\d+)/i;
const SHORT_REPO_PR_RE = /\b([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)#(\d+)\b/;
const PR_HASH_RE = /\b(?:PR|pull\s*request|merge\s*request)\s*#?\s*(\d+)\b/i;
const ANY_PULL_RE = /\/pull\/(\d+)(?:\b|\/)/i;

function extractPrRefFromText(text: string, allowBare = false): PrRef | undefined {
  const trimmed = text.trim();
  if (!trimmed) return undefined;
  const url = URL_PR_RE.exec(trimmed);
  if (url) {
    const rawUrl = trimmed.slice(url.index).split(/[\s)\]>'"]+/)[0];
    return { repo: `${url[1]}/${url[2]}`, number: Number(url[3]), url: rawUrl };
  }
  const short = SHORT_REPO_PR_RE.exec(trimmed);
  if (short) return { repo: short[1], number: Number(short[2]) };
  const prHash = PR_HASH_RE.exec(trimmed);
  if (prHash) return { number: Number(prHash[1]) };
  const anyPull = ANY_PULL_RE.exec(trimmed);
  if (anyPull) return { number: Number(anyPull[1]) };
  if (allowBare) {
    const bare = /^#?(\d+)$/.exec(trimmed);
    if (bare) return { number: Number(bare[1]) };
  }
  return undefined;
}

function extractPrRef(value: unknown, allowBare = true): PrRef | undefined {
  if (typeof value === 'number' && Number.isInteger(value) && value > 0) return { number: value };
  if (typeof value === 'string') return extractPrRefFromText(value, allowBare);
  if (isRecord(value)) {
    const ref: PrRef = {};
    const number = asNumber(value.number ?? value.pr ?? value.pr_number ?? value.prNumber);
    if (number !== undefined && Number.isInteger(number) && number > 0) ref.number = number;
    const url = asString(value.url ?? value.pr_url ?? value.prUrl ?? value.html_url);
    const urlRef = url ? extractPrRefFromText(url) : undefined;
    if (urlRef?.url) ref.url = urlRef.url;
    if (urlRef?.repo) ref.repo = urlRef.repo;
    if (urlRef?.number !== undefined) ref.number = urlRef.number;
    const repo = asString(value.repo ?? value.repository);
    if (repo && repo.includes('/')) ref.repo = repo;
    if (ref.number !== undefined || ref.url !== undefined) return ref;
  }
  return undefined;
}

function formatPrRef(ref: PrRef | undefined): string | null {
  if (!ref) return null;
  if (ref.repo && ref.number !== undefined) return `${ref.repo}#${ref.number}`;
  if (ref.number !== undefined) return `#${ref.number}`;
  return ref.url ?? null;
}

function prRefsMatch(a: PrRef, b: PrRef): boolean {
  if (a.number !== undefined && b.number !== undefined) {
    if (a.number !== b.number) return false;
    if (a.repo && b.repo) return a.repo.toLowerCase() === b.repo.toLowerCase();
    return true;
  }
  if (a.url && b.url) {
    return a.url.replace(/\/+$/, '').toLowerCase() === b.url.replace(/\/+$/, '').toLowerCase();
  }
  return false;
}

function prRefKey(ref: PrRef | undefined): string {
  if (!ref) return '';
  if (ref.repo && ref.number !== undefined) return `${ref.repo.toLowerCase()}#${ref.number}`;
  if (ref.number !== undefined) return `#${ref.number}`;
  return (ref.url ?? '').toLowerCase();
}

function prRefFromItem(item: WorkItem): PrRef | undefined {
  const record = item as unknown as Record<string, unknown>;
  for (const key of ['pr', 'prNumber', 'pr_number', 'pullRequest', 'pull_request']) {
    if (record[key] !== undefined) {
      const ref = extractPrRef(record[key]);
      if (ref) return ref;
    }
  }
  for (const key of ['prUrl', 'pr_url', 'pullRequestUrl', 'pull_request_url']) {
    const value = record[key];
    if (typeof value === 'string') {
      const ref = extractPrRefFromText(value);
      if (ref) return ref;
    }
  }
  return undefined;
}

function mergePrRefs(base: PrRef | undefined, extra: PrRef | undefined): PrRef | undefined {
  if (!base) return extra;
  if (!extra) return base;
  return {
    ...base,
    ...(!base.repo && extra.repo ? { repo: extra.repo } : {}),
    ...(!base.url && extra.url ? { url: extra.url } : {}),
  };
}

function prRefFromActivity(entry: WorkActivityEntry): PrRef | undefined {
  const data = isRecord(entry.data) ? entry.data : undefined;
  let ref: PrRef | undefined;
  if (data) {
    for (const key of ['pr', 'prNumber', 'pr_number', 'pullRequest', 'pull_request']) {
      if (data[key] !== undefined) {
        ref = mergePrRefs(ref, extractPrRef(data[key]));
      }
    }
    for (const key of ['prUrl', 'pr_url', 'url']) {
      const value = data[key];
      if (typeof value === 'string') {
        ref = mergePrRefs(ref, extractPrRefFromText(value));
      }
    }
  }
  if (ref) return ref;
  const detail = typeof entry.detail === 'string' ? entry.detail : '';
  ref = extractPrRefFromText(detail);
  if (ref) return ref;
  const prTyped = /(^|[^a-z])(pr|pull[_-]?request)([^a-z]|$)/i.test(entry.type ?? '');
  if (prTyped) return extractPrRefFromText(detail, true);
  return undefined;
}

function workItemRefsFromPayload(payload: Record<string, unknown>): Set<string> {
  const refs = new Set<string>();
  const add = (value: unknown) => {
    if (typeof value === 'string' && value.trim()) refs.add(normalizeItemRef(value));
  };
  const workItem = payload.work_item ?? payload.workItem;
  if (isRecord(workItem)) {
    add(workItem.id);
    add(workItem.external_id);
    add(workItem.externalId);
  }
  add(payload.work_item_id);
  add(payload.workItemId);
  add(payload.work_item_external_id);
  return refs;
}

function explicitFixedCount(payload: Record<string, unknown>): number | undefined {
  const directKeys = [
    'findings_fixed',
    'findingsFixed',
    'fixed_findings',
    'fixedFindings',
    'resolved_findings',
    'resolvedFindings',
    'findings_resolved',
    'findingsResolved',
  ];
  for (const key of directKeys) {
    const value = asNumber(payload[key]);
    if (value !== undefined && value >= 0) return Math.floor(value);
  }
  if (isRecord(payload.findings)) {
    for (const key of ['fixed', 'resolved', 'fixed_count', 'fixedCount', 'resolved_count', 'resolvedCount']) {
      const value = asNumber(payload.findings[key]);
      if (value !== undefined && value >= 0) return Math.floor(value);
    }
  }
  for (const key of ['autofix', 'autofix_results', 'autofixResults']) {
    const block = payload[key];
    if (isRecord(block)) {
      for (const field of [
        'fixed',
        'fixed_count',
        'fixedCount',
        'resolved',
        'resolved_count',
        'resolvedCount',
        'appliedCount',
        'applied_count',
      ]) {
        const value = asNumber(block[field]);
        if (value !== undefined && value >= 0) return Math.floor(value);
      }
      const outcomes = Array.isArray(block.outcomes)
        ? block.outcomes
        : Array.isArray(block.results)
          ? block.results
          : undefined;
      if (outcomes) {
        return outcomes.filter(
          (outcome) => isRecord(outcome) && (outcome.status === 'fixed' || outcome.resolved === true),
        ).length;
      }
    } else if (Array.isArray(block)) {
      return block.filter((outcome) => isRecord(outcome) && (outcome.status === 'fixed' || outcome.resolved === true))
        .length;
    }
  }
  return undefined;
}

function prRefFromPayload(payload: Record<string, unknown>): PrRef | undefined {
  const repo = asString(payload.repo);
  for (const key of ['pr', 'pr_number', 'prNumber']) {
    if (payload[key] !== undefined) {
      const ref = extractPrRef(payload[key]);
      if (ref) return { ...ref, ...(repo && !ref.repo ? { repo } : {}) };
    }
  }
  for (const key of ['pr_url', 'prUrl', 'pull_request_url', 'pullRequestUrl']) {
    const value = payload[key];
    if (typeof value === 'string') {
      const ref = extractPrRefFromText(value);
      if (ref) return { ...ref, ...(repo && !ref.repo ? { repo } : {}) };
    }
  }
  return undefined;
}

function kindFromSchema(schema: unknown): PrReceiptKind | undefined {
  if (schema === PR_REVIEW_RECEIPT_SCHEMA) return 'pr.review';
  if (schema === PR_MERGE_DECISION_SCHEMA) return 'pr.merge.decision';
  if (schema === PR_DOSSIER_SCHEMA) return 'pr.dossier';
  return undefined;
}

function normalizeKind(kind: unknown): PrReceiptKind | undefined {
  if (kind === 'pr.review' || kind === 'pr.merge.decision' || kind === 'pr.dossier') return kind;
  return undefined;
}

function safePayloadSha(payload: Record<string, unknown>): string {
  try {
    return payloadSha256(payload);
  } catch {
    return '';
  }
}

function parseReceiptRecord(raw: unknown): PrReviewRecord | PrMergeRecord | PrDossierRecord | null {
  if (!isRecord(raw)) return null;
  let payload: Record<string, unknown>;
  let kind: PrReceiptKind | undefined;
  let signed = false;
  let issuedAtRaw: unknown;
  let payloadSha: string | undefined;

  if (raw.schema === 'dirgha.receipt/v1' && isRecord(raw.payload)) {
    payload = raw.payload;
    kind = normalizeKind(raw.kind) ?? kindFromSchema(payload.schema);
    signed = typeof raw.signature === 'string' && raw.signature.trim().length > 0;
    issuedAtRaw = raw.issued_at ?? payload.issued_at ?? payload.issuedAt;
    payloadSha = asString(raw.payload_sha256);
  } else if (isRecord(raw.payload) && (normalizeKind(raw.kind) || kindFromSchema(raw.payload.schema))) {
    payload = raw.payload;
    kind = normalizeKind(raw.kind) ?? kindFromSchema(payload.schema);
    signed = typeof raw.signature === 'string' && raw.signature.trim().length > 0;
    issuedAtRaw = raw.issued_at ?? raw.issuedAt ?? payload.issued_at ?? payload.issuedAt;
    payloadSha = asString(raw.payload_sha256);
  } else {
    kind = kindFromSchema(raw.schema) ?? normalizeKind(raw.kind);
    if (!kind) return null;
    payload = raw;
    signed = false;
    issuedAtRaw = raw.issued_at ?? raw.issuedAt;
  }
  if (!kind || !signed) return null;

  const issuedAtMs = parseTimeMs(issuedAtRaw);
  if (issuedAtMs === null) return null;
  const issuedAt = new Date(issuedAtMs).toISOString();
  const digest = payloadSha ?? safePayloadSha(payload);
  const workItemRefs = workItemRefsFromPayload(payload);

  if (kind === 'pr.review') {
    const findings = isRecord(payload.findings) ? payload.findings : {};
    const findingsTotal = Math.max(0, Math.floor(asNumber(findings.total) ?? 0));
    const findingsOpenHigh = Math.max(0, Math.floor(asNumber(findings.open_high ?? findings.openHigh) ?? 0));
    const costRaw = asNumber(payload.cost_usd ?? payload.costUsd);
    const explicitFixed = explicitFixedCount(payload);
    return {
      kind,
      signed,
      issuedAt,
      issuedAtMs,
      ...(asString(payload.repo) ? { repo: asString(payload.repo) } : {}),
      ...(prRefFromPayload(payload) ? { prRef: prRefFromPayload(payload) } : {}),
      ...(asString(payload.head_sha ?? payload.headSha)
        ? { headSha: asString(payload.head_sha ?? payload.headSha)!.toLowerCase() }
        : {}),
      workItemRefs,
      findingsTotal,
      findingsOpenHigh,
      ...(explicitFixed !== undefined ? { explicitFixed } : {}),
      costUsd: costRaw !== undefined && costRaw >= 0 ? costRaw : 0,
      payloadSha256: digest,
    };
  }

  if (kind === 'pr.merge.decision') {
    const repo = asString(payload.repo);
    const explicitNumber = asNumber(payload.pr ?? payload.pr_number ?? payload.prNumber ?? payload.number);
    const prUrl = asString(payload.pr_url ?? payload.prUrl ?? payload.url);
    const urlRef = prUrl ? extractPrRefFromText(prUrl) : undefined;
    const number =
      explicitNumber !== undefined && Number.isInteger(explicitNumber) && explicitNumber > 0
        ? explicitNumber
        : urlRef?.number;
    if (number === undefined) return null;
    const resolvedRepo = repo ?? urlRef?.repo;
    const ref: PrRef = {
      number,
      ...(resolvedRepo ? { repo: resolvedRepo } : {}),
      ...(prUrl ?? urlRef?.url ? { url: prUrl ?? urlRef?.url } : {}),
    };
    return {
      kind,
      signed,
      issuedAt,
      issuedAtMs,
      ...(resolvedRepo ? { repo: resolvedRepo } : {}),
      ref,
      verdict: (asString(payload.verdict) ?? '').toLowerCase(),
      ...(asString(payload.head_sha ?? payload.headSha)
        ? { headSha: asString(payload.head_sha ?? payload.headSha)!.toLowerCase() }
        : {}),
      ...(asString(payload.review_receipt_sha256 ?? payload.reviewReceiptSha256)
        ? { reviewReceiptSha256: asString(payload.review_receipt_sha256 ?? payload.reviewReceiptSha256) }
        : {}),
      ...(asString(payload.review_artifact_sha256 ?? payload.reviewArtifactSha256)
        ? { reviewArtifactSha256: asString(payload.review_artifact_sha256 ?? payload.reviewArtifactSha256) }
        : {}),
      openedAtMs: parseTimeMs(payload.opened_at ?? payload.openedAt),
      mergedAtMs: parseTimeMs(payload.merged_at ?? payload.mergedAt),
      workItemRefs,
      payloadSha256: digest,
    };
  }

  const repo = asString(payload.repo);
  const explicitNumber = asNumber(payload.pr ?? payload.pr_number ?? payload.prNumber ?? payload.number);
  const prUrl = asString(payload.pr_url ?? payload.prUrl ?? payload.url);
  const urlRef = prUrl ? extractPrRefFromText(prUrl) : undefined;
  const number =
    explicitNumber !== undefined && Number.isInteger(explicitNumber) && explicitNumber > 0
      ? explicitNumber
      : urlRef?.number;
  if (number === undefined) return null;
  const resolvedRepo = repo ?? urlRef?.repo;
  const ref: PrRef = {
    number,
    ...(resolvedRepo ? { repo: resolvedRepo } : {}),
    ...(prUrl ?? urlRef?.url ? { url: prUrl ?? urlRef?.url } : {}),
  };
  return {
    kind: 'pr.dossier',
    signed,
    issuedAt,
    issuedAtMs,
    ...(resolvedRepo ? { repo: resolvedRepo } : {}),
    ref,
    verdict: (asString(payload.verdict) ?? '').toLowerCase(),
    ...(asString(payload.head_sha ?? payload.headSha)
      ? { headSha: asString(payload.head_sha ?? payload.headSha)!.toLowerCase() }
      : {}),
    ...(asString(payload.review_receipt_sha256 ?? payload.reviewReceiptSha256)
      ? { reviewReceiptSha256: asString(payload.review_receipt_sha256 ?? payload.reviewReceiptSha256) }
      : {}),
    ...(asString(payload.merge_decision_receipt_sha256 ?? payload.mergeDecisionReceiptSha256)
      ? {
          mergeDecisionReceiptSha256: asString(
            payload.merge_decision_receipt_sha256 ?? payload.mergeDecisionReceiptSha256,
          ),
        }
      : {}),
    workItemRefs,
    payloadSha256: digest,
  };
}

function parseReceipts(receipts: readonly unknown[]): ParsedReceipts {
  const reviews: PrReviewRecord[] = [];
  const merges: PrMergeRecord[] = [];
  const dossiers: PrDossierRecord[] = [];
  const seen = new Set<string>();
  for (const raw of receipts) {
    const parsed = parseReceiptRecord(raw);
    if (!parsed) continue;
    const dedupeKey = parsed.payloadSha256
      ? `payload:${parsed.payloadSha256}`
      : `${parsed.kind}:${parsed.issuedAt}`;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    if (parsed.kind === 'pr.review') reviews.push(parsed);
    else if (parsed.kind === 'pr.merge.decision') merges.push(parsed);
    else dossiers.push(parsed);
  }
  const byTime = <T extends { issuedAtMs: number; payloadSha256: string }>(a: T, b: T): number =>
    a.issuedAtMs - b.issuedAtMs || compareText(a.payloadSha256, b.payloadSha256);
  reviews.sort(byTime);
  merges.sort(byTime);
  dossiers.sort(byTime);
  return { reviews, merges, dossiers };
}

function reviewMatchesMerge(review: PrReviewRecord, merge: PrMergeRecord): boolean {
  if (merge.reviewReceiptSha256 && review.payloadSha256 && merge.reviewReceiptSha256 === review.payloadSha256) {
    return true;
  }
  if (merge.headSha && review.headSha && merge.headSha === review.headSha) {
    if (!merge.repo || !review.repo || merge.repo.toLowerCase() === review.repo.toLowerCase()) return true;
  }
  if (review.prRef && prRefsMatch(merge.ref, review.prRef)) return true;
  if (setsIntersect(review.workItemRefs, merge.workItemRefs)) {
    if (!merge.repo || !review.repo || merge.repo.toLowerCase() === review.repo.toLowerCase()) return true;
  }
  return false;
}

function dossierLinks(dossier: PrDossierRecord, review: PrReviewRecord, merge: PrMergeRecord): boolean {
  if (!dossier.reviewReceiptSha256 || !dossier.mergeDecisionReceiptSha256) return false;
  return (
    dossier.reviewReceiptSha256 === review.payloadSha256 &&
    dossier.mergeDecisionReceiptSha256 === merge.payloadSha256
  );
}

function reviewMatchesMergeViaDossiers(
  review: PrReviewRecord,
  merge: PrMergeRecord,
  dossiers: readonly PrDossierRecord[],
): boolean {
  if (reviewMatchesMerge(review, merge)) return true;
  return dossiers.some((dossier) => dossierLinks(dossier, review, merge));
}

function inWindow(ms: number | null, sinceMs: number | null, untilMs: number): boolean {
  if (ms === null) return false;
  if (ms > untilMs) return false;
  return sinceMs === null || ms >= sinceMs;
}

function resolveNowMs(now: WorkMetricsInput['now']): number {
  if (typeof now === 'function') {
    const value = now();
    const ms = value instanceof Date ? value.getTime() : Number.NaN;
    return Number.isNaN(ms) ? Date.now() : ms;
  }
  const ms = parseTimeMs(now);
  return ms === null ? Date.now() : ms;
}

function resolveSinceMs(since: WorkMetricsInput['since']): number | null {
  if (since === null || since === undefined) return null;
  return parseTimeMs(since);
}

function completionMsFor(item: WorkItem): number | null {
  return parseTimeMs(item.completedAt) ?? parseTimeMs(item.updatedAt) ?? parseTimeMs(item.createdAt);
}

function buildItemContexts(items: readonly WorkItem[], activity: readonly WorkActivityEntry[]): ItemContext[] {
  const activityByKey = new Map<string, WorkActivityEntry[]>();
  for (const entry of activity) {
    if (typeof entry.item !== 'string' || !entry.item.trim()) continue;
    const key = normalizeItemRef(entry.item);
    const list = activityByKey.get(key);
    if (list) list.push(entry);
    else activityByKey.set(key, [entry]);
  }

  return items.map((item) => {
    const keys = itemRefKeys(item);
    const entries: WorkActivityEntry[] = [];
    const seen = new Set<WorkActivityEntry>();
    for (const key of keys) {
      for (const entry of activityByKey.get(key) ?? []) {
        if (!seen.has(entry)) {
          seen.add(entry);
          entries.push(entry);
        }
      }
    }
    entries.sort((a, b) => {
      const am = parseTimeMs(a.at);
      const bm = parseTimeMs(b.at);
      if (am === null && bm === null) return 0;
      if (am === null) return 1;
      if (bm === null) return -1;
      return am - bm;
    });

    const itemRepo = typeof item.repo === 'string' && item.repo.includes('/') ? item.repo : undefined;
    const withItemRepo = (ref: PrRef): PrRef => (itemRepo && !ref.repo ? { ...ref, repo: itemRepo } : ref);
    const links: PrLink[] = [];
    const activityMs: number[] = [];
    for (const entry of entries) {
      const atMs = parseTimeMs(entry.at);
      if (atMs !== null) activityMs.push(atMs);
      const ref = prRefFromActivity(entry);
      if (ref) {
        links.push({ ref: withItemRepo(ref), atMs, at: isoOrNull(atMs) });
      }
    }
    for (const comment of item.comments ?? []) {
      if (!comment || typeof comment.body !== 'string') continue;
      const ref = extractPrRefFromText(comment.body);
      if (!ref) continue;
      const atMs = parseTimeMs(comment.at);
      links.push({ ref: withItemRepo(ref), atMs, at: isoOrNull(atMs) });
    }
    const itemRef = prRefFromItem(item);
    if (itemRef) {
      const atRaw = item.updatedAt ?? item.completedAt ?? item.createdAt;
      const atMs = parseTimeMs(atRaw);
      links.push({ ref: withItemRepo(itemRef), atMs, at: isoOrNull(atMs) });
    }
    links.sort((a, b) => {
      if (a.atMs === null && b.atMs === null) return compareText(formatPrRef(a.ref) ?? '', formatPrRef(b.ref) ?? '');
      if (a.atMs === null) return 1;
      if (b.atMs === null) return -1;
      return a.atMs - b.atMs || compareText(formatPrRef(a.ref) ?? '', formatPrRef(b.ref) ?? '');
    });
    const firstTimedLink = links.find((link) => link.atMs !== null);
    const firstLink = firstTimedLink ?? links[0];
    const createdMs = parseTimeMs(item.createdAt);
    const completedMs = parseTimeMs(item.completedAt);
    return {
      item,
      keys,
      links,
      ...(firstLink ? { firstLink } : {}),
      ...(firstTimedLink ? { firstTimedLink } : {}),
      createdMs,
      completedMs,
      completionMs: completionMsFor(item),
      activityMs,
    };
  });
}

function itemMatchesKeys(keys: ReadonlySet<string>, refs: ReadonlySet<string>): boolean {
  return setsIntersect(keys, refs);
}

function itemMatchesPrRefs(ctx: ItemContext, refs: readonly PrRef[]): boolean {
  for (const ref of refs) {
    for (const link of ctx.links) {
      if (prRefsMatch(link.ref, ref)) return true;
    }
  }
  return false;
}

function buildFindingsEvents(reviews: readonly PrReviewRecord[]): FindingsFixedEvent[] {
  const groups = new Map<string, PrReviewRecord[]>();
  for (const review of reviews) {
    let key = '';
    if (review.workItemRefs.size > 0) {
      key = `wi:${[...review.workItemRefs].sort(compareText).join(',')}`;
    } else if (review.prRef) {
      key = `pr:${prRefKey(review.prRef)}`;
    } else if (review.headSha) {
      key = `head:${(review.repo ?? '').toLowerCase()}:${review.headSha}`;
    } else {
      key = `receipt:${review.payloadSha256}`;
    }
    const list = groups.get(key);
    if (list) list.push(review);
    else groups.set(key, [review]);
  }

  const events: FindingsFixedEvent[] = [];
  for (const group of groups.values()) {
    group.sort((a, b) => a.issuedAtMs - b.issuedAtMs || compareText(a.payloadSha256, b.payloadSha256));
    const workItemRefs = new Set<string>();
    const prRefs: PrRef[] = [];
    for (const review of group) {
      for (const ref of review.workItemRefs) workItemRefs.add(ref);
      if (review.prRef && !prRefs.some((existing) => prRefsMatch(existing, review.prRef!))) {
        prRefs.push(review.prRef);
      }
    }
    const withExplicit = group.filter((review) => review.explicitFixed !== undefined);
    if (withExplicit.length > 0) {
      for (const review of withExplicit) {
        const count = review.explicitFixed ?? 0;
        if (count > 0) {
          events.push({ atMs: review.issuedAtMs, count, workItemRefs, prRefs });
        }
      }
      continue;
    }
    if (group.length >= 2) {
      const first = group[0]!;
      const last = group[group.length - 1]!;
      const fixed = Math.max(0, first.findingsTotal - last.findingsTotal);
      if (fixed > 0) {
        events.push({ atMs: last.issuedAtMs, count: fixed, workItemRefs, prRefs });
      }
    }
  }
  return events;
}

function buildMergedEntries(
  contexts: readonly ItemContext[],
  merges: readonly PrMergeRecord[],
): MergedPrEntry[] {
  const entries: MergedPrEntry[] = [];
  const findForRef = (ref: PrRef): MergedPrEntry | undefined =>
    entries.find((entry) => entry.refs.some((existing) => prRefsMatch(existing, ref)));
  const findForRefs = (refs: ReadonlySet<string>): MergedPrEntry | undefined =>
    entries.find((entry) => setsIntersect(entry.itemRefs, refs));

  for (const merge of merges) {
    if (merge.verdict !== 'allow') continue;
    let entry = findForRef(merge.ref);
    if (!entry && merge.workItemRefs.size > 0) entry = findForRefs(merge.workItemRefs);
    if (!entry) {
      entry = { refs: [], merges: [], items: [], itemRefs: new Set() };
      entries.push(entry);
    }
    entry.merges.push(merge);
    if (!entry.refs.some((existing) => prRefsMatch(existing, merge.ref))) entry.refs.push(merge.ref);
    for (const ref of merge.workItemRefs) entry.itemRefs.add(ref);
  }

  for (const ctx of contexts) {
    for (const entry of entries) {
      if (setsIntersect(entry.itemRefs, ctx.keys)) {
        if (!entry.items.includes(ctx.item)) entry.items.push(ctx.item);
        for (const key of ctx.keys) entry.itemRefs.add(key);
      }
    }
  }

  for (const ctx of contexts) {
    if (ctx.item.status !== 'done') continue;
    const linkRef = ctx.firstLink?.ref;
    if (!linkRef) continue;
    let entry = findForRefs(ctx.keys);
    if (!entry) entry = findForRef(linkRef);
    if (!entry) {
      entry = { refs: [], merges: [], items: [], itemRefs: new Set() };
      entries.push(entry);
    }
    if (!entry.items.includes(ctx.item)) entry.items.push(ctx.item);
    for (const key of ctx.keys) entry.itemRefs.add(key);
    if (!entry.refs.some((existing) => prRefsMatch(existing, linkRef))) entry.refs.push(linkRef);
  }

  return entries;
}

function entryMatchesReview(
  entry: MergedPrEntry,
  review: PrReviewRecord,
  dossiers: readonly PrDossierRecord[],
): boolean {
  for (const merge of entry.merges) {
    if (reviewMatchesMergeViaDossiers(review, merge, dossiers)) return true;
  }
  if (setsIntersect(entry.itemRefs, review.workItemRefs)) return true;
  if (review.prRef && entry.refs.some((ref) => prRefsMatch(ref, review.prRef!))) return true;
  return false;
}

function entryInWindow(
  entry: MergedPrEntry,
  sinceMs: number | null,
  untilMs: number,
): boolean {
  if (sinceMs === null) return true;
  if (entry.merges.some((merge) => inWindow(merge.mergedAtMs ?? merge.issuedAtMs, sinceMs, untilMs))) {
    return true;
  }
  if (entry.merges.some((merge) => inWindow(merge.issuedAtMs, sinceMs, untilMs))) return true;
  return entry.items.some((item) => inWindow(completionMsFor(item), sinceMs, untilMs));
}

function cycleHoursForEntry(
  entry: MergedPrEntry,
  reviews: readonly PrReviewRecord[],
  dossiers: readonly PrDossierRecord[],
): number | null {
  const matchingReviews = reviews.filter((review) => entryMatchesReview(entry, review, dossiers));
  const firstReviewMs =
    matchingReviews.length > 0 ? Math.min(...matchingReviews.map((review) => review.issuedAtMs)) : null;
  const allowMerges = entry.merges
    .filter((merge) => merge.verdict === 'allow')
    .sort((a, b) => a.issuedAtMs - b.issuedAtMs || compareText(prRefKey(a.ref), prRefKey(b.ref)));
  for (const merge of allowMerges) {
    const mergedMs = merge.mergedAtMs ?? merge.issuedAtMs;
    if (merge.openedAtMs !== null) {
      if (mergedMs >= merge.openedAtMs) return (mergedMs - merge.openedAtMs) / HOUR_MS;
      continue;
    }
    if (firstReviewMs !== null && mergedMs >= firstReviewMs) {
      return (mergedMs - firstReviewMs) / HOUR_MS;
    }
  }
  if (allowMerges.length === 0 && firstReviewMs !== null) {
    const itemCompletion = entry.items
      .filter((item) => item.status === 'done')
      .map(completionMsFor)
      .filter((value): value is number => value !== null)
      .sort((a, b) => a - b)[0];
    if (itemCompletion !== undefined && itemCompletion >= firstReviewMs) {
      return (itemCompletion - firstReviewMs) / HOUR_MS;
    }
  }
  return null;
}

function entryMatchesItem(entry: MergedPrEntry, ctx: ItemContext): boolean {
  if (entry.items.includes(ctx.item)) return true;
  if (setsIntersect(entry.itemRefs, ctx.keys)) return true;
  return ctx.links.some((link) => entry.refs.some((ref) => prRefsMatch(ref, link.ref)));
}

function resolveWindow(
  sinceMs: number | null,
  untilMs: number,
  contexts: readonly ItemContext[],
  activity: readonly WorkActivityEntry[],
  receipts: ParsedReceipts,
): { window: WorkMetricsWindow; weeksExact: number } {
  let startMs = untilMs;
  if (sinceMs !== null) {
    startMs = sinceMs;
  } else {
    const consider = (ms: number | null) => {
      if (ms !== null && ms < startMs) startMs = ms;
    };
    for (const ctx of contexts) {
      consider(ctx.createdMs);
      consider(ctx.completedMs);
      consider(parseTimeMs(ctx.item.updatedAt));
      for (const ms of ctx.activityMs) consider(ms);
    }
    for (const entry of activity) consider(parseTimeMs(entry.at));
    for (const receipt of [...receipts.reviews, ...receipts.merges, ...receipts.dossiers]) {
      consider(receipt.issuedAtMs);
    }
  }
  const days = Math.max(0, (untilMs - startMs) / DAY_MS);
  const weeksExact = Math.max(1, days / 7);
  return {
    window: {
      since: sinceMs === null ? null : new Date(sinceMs).toISOString(),
      until: new Date(untilMs).toISOString(),
      days: round2(days),
      weeks: round2(weeksExact),
    },
    weeksExact,
  };
}

export function computeWorkMetrics(input: WorkMetricsInput = {}): WorkMetricsReport {
  const nowMs = resolveNowMs(input.now);
  const sinceMs = resolveSinceMs(input.since);
  const rawItems = Array.isArray(input.items) ? input.items : [];
  const activity = Array.isArray(input.activity) ? input.activity : [];
  const rawReceipts = Array.isArray(input.receipts) ? input.receipts : [];
  const items = rawItems.filter(
    (item): item is WorkItem =>
      Boolean(item) && typeof item === 'object' && typeof (item as WorkItem).id === 'string',
  );

  const receipts = parseReceipts(rawReceipts);
  const contexts = buildItemContexts(items, activity);
  const findingsEvents = buildFindingsEvents(receipts.reviews);
  const mergedEntries = buildMergedEntries(contexts, receipts.merges);
  const { window, weeksExact } = resolveWindow(sinceMs, nowMs, contexts, activity, receipts);

  const windowEntries = mergedEntries.filter((entry) => entryInWindow(entry, sinceMs, nowMs));
  let coveredMergedPrs = 0;
  for (const entry of windowEntries) {
    const hasMergeReceipt = entry.merges.some((merge) => merge.signed && merge.verdict === 'allow');
    const hasReviewReceipt = receipts.reviews.some((review) =>
      entryMatchesReview(entry, review, receipts.dossiers),
    );
    if (hasMergeReceipt && hasReviewReceipt) coveredMergedPrs += 1;
  }
  const mergedPrs = windowEntries.length;
  const receiptCoverage = mergedPrs > 0 ? round2((coveredMergedPrs / mergedPrs) * 100) : 0;

  const cycleSamples: number[] = [];
  for (const entry of windowEntries) {
    const hours = cycleHoursForEntry(entry, receipts.reviews, receipts.dossiers);
    if (hours !== null) cycleSamples.push(hours);
  }

  const reviewReceiptsInWindow = receipts.reviews.filter((review) =>
    inWindow(review.issuedAtMs, sinceMs, nowMs),
  );
  const reviewCostRaw = reviewReceiptsInWindow.reduce((sum, review) => sum + review.costUsd, 0);
  const reviewCostUsd = round4(reviewCostRaw);
  const costPerMergedPr = mergedPrs > 0 ? round4(reviewCostRaw / mergedPrs) : 0;
  const findingsFixed = findingsEvents
    .filter((event) => inWindow(event.atMs, sinceMs, nowMs))
    .reduce((sum, event) => sum + event.count, 0);

  let completed = 0;
  let wip = 0;
  for (const ctx of contexts) {
    if (ctx.item.status === 'in_progress' || ctx.item.status === 'in_review') wip += 1;
    if (ctx.item.status === 'done' && inWindow(ctx.completionMs, sinceMs, nowMs)) completed += 1;
  }
  const throughput = round2(completed / weeksExact);

  const rows: WorkItemMetrics[] = [];
  const issueToPrHours: number[] = [];
  for (const ctx of contexts) {
    const linkedReviews = receipts.reviews.filter(
      (review) =>
        itemMatchesKeys(ctx.keys, review.workItemRefs) ||
        (review.prRef ? itemMatchesPrRefs(ctx, [review.prRef]) : false),
    );
    const linkedMerges = receipts.merges.filter(
      (merge) => itemMatchesKeys(ctx.keys, merge.workItemRefs) || itemMatchesPrRefs(ctx, [merge.ref]),
    );
    const linkedDossiers = receipts.dossiers.filter(
      (dossier) => itemMatchesKeys(ctx.keys, dossier.workItemRefs) || itemMatchesPrRefs(ctx, [dossier.ref]),
    );

    const inReportingWindow =
      sinceMs === null ||
      inWindow(ctx.createdMs, sinceMs, nowMs) ||
      inWindow(ctx.completedMs, sinceMs, nowMs) ||
      inWindow(ctx.completionMs, sinceMs, nowMs) ||
      (ctx.firstTimedLink?.atMs !== undefined && inWindow(ctx.firstTimedLink.atMs, sinceMs, nowMs)) ||
      ctx.activityMs.some((ms) => inWindow(ms, sinceMs, nowMs)) ||
      linkedReviews.some((review) => inWindow(review.issuedAtMs, sinceMs, nowMs)) ||
      linkedMerges.some((merge) => inWindow(merge.mergedAtMs ?? merge.issuedAtMs, sinceMs, nowMs)) ||
      linkedDossiers.some((dossier) => inWindow(dossier.issuedAtMs, sinceMs, nowMs));
    if (!inReportingWindow) continue;

    const firstTimedLink = ctx.firstTimedLink;
    const prLabel = formatPrRef(ctx.firstLink?.ref);
    const issueHours =
      ctx.createdMs !== null && firstTimedLink?.atMs != null
        ? Math.max(0, (firstTimedLink.atMs - ctx.createdMs) / HOUR_MS)
        : null;
    if (issueHours !== null) issueToPrHours.push(issueHours);

    const itemCycles: number[] = [];
    for (const entry of mergedEntries) {
      if (!entryMatchesItem(entry, ctx)) continue;
      const hours = cycleHoursForEntry(entry, receipts.reviews, receipts.dossiers);
      if (hours !== null) itemCycles.push(hours);
    }
    const itemCycleMedian = median(itemCycles);
    const itemFindingsFixed = findingsEvents
      .filter(
        (event) => setsIntersect(ctx.keys, event.workItemRefs) || itemMatchesPrRefs(ctx, event.prRefs),
      )
      .reduce((sum, event) => sum + event.count, 0);
    const itemCostRaw = linkedReviews.reduce((sum, review) => sum + review.costUsd, 0);
    const merged =
      (ctx.item.status === 'done' && ctx.firstLink !== undefined) ||
      linkedMerges.some((merge) => merge.verdict === 'allow');

    rows.push({
      id: ctx.item.id,
      externalId: typeof ctx.item.externalId === 'string' ? ctx.item.externalId : ctx.item.id,
      title: typeof ctx.item.title === 'string' ? ctx.item.title : '',
      status: ctx.item.status,
      createdAt: isoOrNull(ctx.createdMs),
      completedAt: isoOrNull(ctx.completedMs),
      pr: prLabel,
      firstPrAt: isoOrNull(firstTimedLink?.atMs ?? null),
      issueToPrHours: issueHours === null ? null : round2(issueHours),
      prCycleHours: itemCycleMedian === null ? null : round2(itemCycleMedian),
      merged,
      hasReviewReceipt: linkedReviews.length > 0,
      hasMergeDecisionReceipt: linkedMerges.some((merge) => merge.verdict === 'allow'),
      findingsFixed: itemFindingsFixed,
      costUsd: round4(itemCostRaw),
    });
  }
  rows.sort((a, b) => compareText(a.id, b.id));

  const issueMedian = median(issueToPrHours);
  const cycleMedian = median(cycleSamples);

  return {
    window,
    totals: {
      items: rows.length,
      wip,
      completed,
      throughput,
      issueToPrTime: {
        medianHours: issueMedian === null ? null : round2(issueMedian),
        samples: issueToPrHours.length,
      },
      prCycleTime: {
        medianHours: cycleMedian === null ? null : round2(cycleMedian),
        samples: cycleSamples.length,
      },
      mergedPrs,
      coveredMergedPrs,
      receiptCoverage,
      reviewReceipts: reviewReceiptsInWindow.length,
      findingsFixed,
      reviewCostUsd,
      costPerMergedPr,
    },
    items: rows,
  };
}

function normalizeLoadedItem(entry: Record<string, unknown>): WorkItem {
  const id = String(entry.id);
  return {
    ...(entry as unknown as WorkItem),
    source: (typeof entry.source === 'string' ? entry.source : 'local') as WorkItem['source'],
    id,
    externalId: typeof entry.externalId === 'string' ? entry.externalId : id.replace(/^local:/, ''),
    title: typeof entry.title === 'string' ? entry.title : '',
    description: typeof entry.description === 'string' ? entry.description : '',
    status: (typeof entry.status === 'string' ? entry.status : 'backlog') as WorkItemStatus,
    labels: Array.isArray(entry.labels)
      ? entry.labels.filter((label): label is string => typeof label === 'string')
      : [],
    acceptance: Array.isArray(entry.acceptance)
      ? entry.acceptance.filter((criterion): criterion is string => typeof criterion === 'string')
      : [],
  };
}

async function readItemsFile(path: string): Promise<WorkItem[]> {
  try {
    const raw = await readFile(path, 'utf8');
    const parsed = JSON.parse(raw) as unknown;
    const list = Array.isArray(parsed)
      ? parsed
      : isRecord(parsed) && Array.isArray(parsed.items)
        ? parsed.items
        : [];
    return list.filter(isRecord).filter((entry) => typeof entry.id === 'string').map(normalizeLoadedItem);
  } catch {
    return [];
  }
}

async function readActivityFile(path: string): Promise<WorkActivityEntry[]> {
  try {
    const raw = await readFile(path, 'utf8');
    const entries: WorkActivityEntry[] = [];
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const parsed = JSON.parse(trimmed) as unknown;
        if (isRecord(parsed) && typeof parsed.item === 'string' && typeof parsed.type === 'string') {
          entries.push({
            at: typeof parsed.at === 'string' ? parsed.at : '',
            item: parsed.item,
            type: parsed.type,
            ...(typeof parsed.actor === 'string' ? { actor: parsed.actor } : {}),
            ...(typeof parsed.detail === 'string' ? { detail: parsed.detail } : {}),
            ...(isRecord(parsed.data) ? { data: parsed.data } : {}),
          });
        }
      } catch {
        // Skip a torn or malformed activity line rather than failing the report.
      }
    }
    return entries;
  } catch {
    return [];
  }
}

async function readLedgerFile(path: string): Promise<unknown[]> {
  try {
    const raw = await readFile(path, 'utf8');
    const trimmed = raw.trim();
    if (!trimmed) return [];
    if (trimmed.startsWith('[')) {
      try {
        const parsed = JSON.parse(trimmed) as unknown;
        if (Array.isArray(parsed)) return parsed;
      } catch {
        // Fall through to JSONL parsing.
      }
    }
    const records: unknown[] = [];
    for (const line of raw.split(/\r?\n/)) {
      const entry = line.trim();
      if (!entry) continue;
      try {
        const parsed = JSON.parse(entry) as unknown;
        if (isRecord(parsed)) records.push(parsed);
      } catch {
        // Skip a torn or malformed ledger line.
      }
    }
    return records;
  } catch {
    return [];
  }
}

const RECEIPT_FILE_RE = /\.(?:json|jsonl)$/i;

function parseReceiptText(text: string): unknown[] {
  const trimmed = text.trim();
  if (!trimmed) return [];
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    if (Array.isArray(parsed)) return parsed;
    if (isRecord(parsed)) {
      if (parsed.schema === 'dirgha.evidence-bundle/1' && Array.isArray(parsed.receipts)) {
        return parsed.receipts;
      }
      return [parsed];
    }
    return [];
  } catch {
    const records: unknown[] = [];
    for (const line of text.split(/\r?\n/)) {
      const entry = line.trim();
      if (!entry) continue;
      try {
        const parsed = JSON.parse(entry) as unknown;
        if (isRecord(parsed)) records.push(parsed);
      } catch {
        // Skip a malformed JSONL line.
      }
    }
    return records;
  }
}

async function readReceiptFile(path: string): Promise<unknown[]> {
  try {
    return parseReceiptText(await readFile(path, 'utf8'));
  } catch {
    return [];
  }
}

async function readReceiptPath(path: string): Promise<unknown[]> {
  let info;
  try {
    info = await stat(path);
  } catch {
    return [];
  }
  if (info.isDirectory()) {
    let entries;
    try {
      entries = await readdir(path, { withFileTypes: true });
    } catch {
      return [];
    }
    const names = entries
      .filter((entry) => entry.isFile() && RECEIPT_FILE_RE.test(entry.name))
      .map((entry) => entry.name)
      .sort(compareText);
    const records: unknown[] = [];
    for (const name of names) {
      records.push(...(await readReceiptFile(join(path, name))));
    }
    return records;
  }
  if (info.isFile()) return readReceiptFile(path);
  return [];
}

/**
 * Load the local work files, the workspace evidence ledger and receipt files
 * (`<cwd>/.dirgha/receipts` plus any `receiptPaths`), then compute the metrics
 * report. Missing or malformed files yield an empty report; this function
 * never throws for file I/O or parse errors.
 */
export async function collectWorkMetrics(options: WorkMetricsLoadOptions): Promise<WorkMetricsReport> {
  const cwd = resolve(options.cwd);
  const items = options.items
    ? [...options.items]
    : await readItemsFile(options.itemsFile ? resolve(cwd, options.itemsFile) : join(cwd, LOCAL_WORK_FILE));
  const activity = options.activity
    ? [...options.activity]
    : await readActivityFile(
        options.activityFile ? resolve(cwd, options.activityFile) : join(cwd, LOCAL_ACTIVITY_FILE),
      );
  let ledgerRecords: readonly unknown[];
  if (options.receipts) {
    ledgerRecords = options.receipts;
  } else {
    let ledgerPath: string | undefined;
    try {
      ledgerPath = options.ledgerPath ? resolve(cwd, options.ledgerPath) : evidenceLedgerPath(cwd);
    } catch {
      ledgerPath = undefined;
    }
    ledgerRecords = ledgerPath ? await readLedgerFile(ledgerPath) : [];
  }
  const fileRecords: unknown[] = [];
  if (options.readDefaultReceipts !== false) {
    fileRecords.push(...(await readReceiptPath(join(cwd, '.dirgha', 'receipts'))));
  }
  for (const receiptPath of options.receiptPaths ?? []) {
    if (typeof receiptPath !== 'string' || !receiptPath.trim()) continue;
    fileRecords.push(...(await readReceiptPath(resolve(cwd, receiptPath))));
  }
  return computeWorkMetrics({
    ...options,
    items,
    activity,
    receipts: [...ledgerRecords, ...fileRecords],
  });
}

function formatHours(hours: number | null): string {
  return hours === null ? 'n/a' : `${hours.toFixed(2)}h`;
}

function formatUsd(value: number): string {
  return `$${value.toFixed(4)}`;
}

function plural(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? '' : 's'}`;
}

/** Render the report as a compact text summary plus one table row per item. */
export function renderWorkMetrics(report: WorkMetricsReport): string {
  const { window, totals, items } = report;
  const lines: string[] = [];
  lines.push(
    `Work metrics  window: ${window.since ?? 'all-time'} .. ${window.until} (${window.days.toFixed(2)}d / ${window.weeks.toFixed(2)}w)`,
  );
  lines.push(
    `  items: ${totals.items}  wip: ${totals.wip}  completed: ${totals.completed}  throughput: ${totals.throughput.toFixed(2)}/week`,
  );
  lines.push(
    `  issueToPrTime: ${formatHours(totals.issueToPrTime.medianHours)} median (${plural(totals.issueToPrTime.samples, 'sample')})`,
  );
  lines.push(
    `  prCycleTime: ${formatHours(totals.prCycleTime.medianHours)} median (${plural(totals.prCycleTime.samples, 'sample')})`,
  );
  lines.push(
    `  receiptCoverage: ${totals.receiptCoverage.toFixed(2)}% (${totals.coveredMergedPrs}/${totals.mergedPrs} merged PRs)`,
  );
  lines.push(`  findingsFixed: ${totals.findingsFixed}`);
  lines.push(
    `  costPerMergedPr: ${formatUsd(totals.costPerMergedPr)} (review cost ${formatUsd(totals.reviewCostUsd)}, ${plural(totals.reviewReceipts, 'review receipt')})`,
  );
  lines.push('');
  if (items.length === 0) {
    lines.push('No work items.');
    return `${lines.join('\n')}\n`;
  }
  const headers = ['ID', 'STATUS', 'PR', 'ISSUE->PR', 'PR CYCLE', 'MERGED', 'REVIEW', 'MERGE', 'FIXED', 'COST'];
  const rows = items.map((item) => [
    item.id,
    item.status,
    item.pr ?? 'n/a',
    formatHours(item.issueToPrHours),
    formatHours(item.prCycleHours),
    item.merged ? 'yes' : 'no',
    item.hasReviewReceipt ? 'yes' : 'no',
    item.hasMergeDecisionReceipt ? 'yes' : 'no',
    String(item.findingsFixed),
    formatUsd(item.costUsd),
  ]);
  const widths = headers.map((header, index) =>
    Math.max(header.length, ...rows.map((row) => (row[index] ?? '').length)),
  );
  const formatRow = (cells: readonly string[]): string =>
    cells
      .map((cell, index) => (index === cells.length - 1 ? cell : cell.padEnd(widths[index] ?? cell.length)))
      .join('  ')
      .trimEnd();
  lines.push(formatRow(headers));
  for (const row of rows) lines.push(formatRow(row));
  return `${lines.join('\n')}\n`;
}
