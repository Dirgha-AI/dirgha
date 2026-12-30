import { generateKeyPairSync } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { evidenceLedgerPath } from '../../evidence/ledger.js';
import {
  PR_MERGE_DECISION_SCHEMA,
  PR_REVIEW_RECEIPT_SCHEMA,
  signPrMergeDecision,
  signPrReviewReceipt,
  type PrMergeDecisionPayload,
  type PrReviewReceiptPayload,
} from '../../pr/receipt.js';
import type { CanonicalReceipt } from '../../receipts/schema.js';
import { payloadSha256 } from '../../receipts/canonical.js';
import { collectWorkMetrics, computeWorkMetrics, renderWorkMetrics } from '../metrics.js';
import type { WorkActivityEntry, WorkItem } from '../types.js';

const NOW = '2026-12-30T12:00:00.000Z';
const KEY = generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
const KEY_ID = 'metrics-test-key';

function item(overrides: Partial<WorkItem> & { id: string }): WorkItem {
  return {
    source: 'local',
    externalId: overrides.id.replace(/^local:/, ''),
    title: `Item ${overrides.id}`,
    description: '',
    status: 'planned',
    labels: [],
    acceptance: [],
    ...overrides,
  };
}

function makeReview(options: {
  issuedAt: string;
  workItem?: string;
  repo?: string;
  findingsTotal: number;
  openHigh?: number;
  costUsd?: number;
  extra?: Record<string, unknown>;
}): CanonicalReceipt {
  const payload: PrReviewReceiptPayload = {
    schema: PR_REVIEW_RECEIPT_SCHEMA,
    base: 'main',
    head: `feat/${options.workItem ?? 'change'}`,
    diff_sha256: 'a'.repeat(64),
    artifact_sha256: 'b'.repeat(64),
    findings: {
      total: options.findingsTotal,
      by_severity: {},
      by_category: {},
      open_high: options.openHigh ?? 0,
    },
    reviewer: { kind: 'model', name: 'test-reviewer' },
    issued_at: options.issuedAt,
    ...(options.workItem
      ? { work_item: { source: 'local', id: options.workItem, external_id: options.workItem } }
      : {}),
    ...(options.repo ? { repo: options.repo } : {}),
    ...(options.costUsd !== undefined ? { cost_usd: options.costUsd } : {}),
  };
  if (options.extra) Object.assign(payload as unknown as Record<string, unknown>, options.extra);
  return signPrReviewReceipt(payload, KEY, { keyId: KEY_ID });
}

function makeMerge(options: {
  repo: string;
  pr: number;
  issuedAt: string;
  reviewReceipt?: CanonicalReceipt;
  workItem?: string;
  openedAt?: string;
  mergedAt?: string;
}): CanonicalReceipt {
  const payload: PrMergeDecisionPayload = {
    schema: PR_MERGE_DECISION_SCHEMA,
    repo: options.repo,
    pr: options.pr,
    head_sha: String(options.pr).padStart(40, '0'),
    base: 'main',
    verdict: 'allow',
    gates: [],
    reasons: [],
    issued_at: options.issuedAt,
    ...(options.reviewReceipt
      ? { review_receipt_sha256: payloadSha256(options.reviewReceipt.payload) }
      : {}),
    ...(options.workItem
      ? { work_item: { source: 'local', id: options.workItem, external_id: options.workItem } }
      : {}),
  };
  if (options.openedAt) (payload as unknown as Record<string, unknown>).opened_at = options.openedAt;
  if (options.mergedAt) (payload as unknown as Record<string, unknown>).merged_at = options.mergedAt;
  return signPrMergeDecision(payload, KEY, { keyId: KEY_ID });
}

const ITEMS: WorkItem[] = [
  item({
    id: 'local:local-1',
    title: 'Ship parser fix',
    status: 'done',
    repo: 'acme/app',
    createdAt: '2026-12-01T00:00:00.000Z',
    completedAt: '2026-12-04T00:00:00.000Z',
    updatedAt: '2026-12-04T00:00:00.000Z',
    comments: [
      {
        at: '2026-12-02T00:00:00.000Z',
        author: 'dirgha',
        body: 'PR #12 linked to local:local-1: https://github.com/acme/app/pull/12',
      },
    ],
  }),
  item({
    id: 'local:local-2',
    title: 'Ship review fixes',
    status: 'done',
    repo: 'acme/app',
    createdAt: '2026-12-05T00:00:00.000Z',
    completedAt: '2026-12-10T00:00:00.000Z',
    updatedAt: '2026-12-10T00:00:00.000Z',
  }),
  item({
    id: 'local:local-3',
    title: 'Refactor query',
    status: 'in_progress',
    createdAt: '2026-12-08T00:00:00.000Z',
  }),
  item({
    id: 'local:local-4',
    title: 'Review docs',
    status: 'in_review',
    createdAt: '2026-12-09T00:00:00.000Z',
  }),
  item({
    id: 'local:local-5',
    title: 'Old release item',
    status: 'done',
    repo: 'acme/app',
    createdAt: '2026-11-18T00:00:00.000Z',
    completedAt: '2026-11-20T00:00:00.000Z',
    updatedAt: '2026-11-20T00:00:00.000Z',
  }),
  item({
    id: 'local:local-6',
    title: 'Docs follow-up',
    status: 'done',
    repo: 'acme/app',
    createdAt: '2026-12-10T00:00:00.000Z',
    completedAt: '2026-12-12T12:00:00.000Z',
    updatedAt: '2026-12-12T12:00:00.000Z',
  }),
];

const ACTIVITY: WorkActivityEntry[] = [
  {
    at: '2026-11-18T12:00:00.000Z',
    item: 'local:local-5',
    type: 'commented',
    detail: 'PR #9 linked to local:local-5.',
  },
  {
    at: '2026-12-02T00:00:00.000Z',
    item: 'local:local-1',
    type: 'commented',
    detail: 'PR #12 linked to local:local-1: https://github.com/acme/app/pull/12',
  },
  {
    at: '2026-12-06T12:00:00.000Z',
    item: 'local-2',
    type: 'pr_linked',
    detail: 'PR #13',
    data: { pr: 13, pr_url: 'https://github.com/acme/app/pull/13' },
  },
  {
    at: '2026-12-12T00:00:00.000Z',
    item: 'local:local-6',
    type: 'commented',
    detail: 'PR #15 linked to local:local-6.',
  },
];

const R0A = makeReview({
  issuedAt: '2026-11-19T12:00:00.000Z',
  workItem: 'local-5',
  repo: 'acme/app',
  findingsTotal: 4,
  openHigh: 1,
  costUsd: 0.5,
});
const R0B = makeReview({
  issuedAt: '2026-11-20T00:00:00.000Z',
  workItem: 'local-5',
  repo: 'acme/app',
  findingsTotal: 2,
  openHigh: 0,
  costUsd: 0.5,
});
const M0 = makeMerge({
  repo: 'acme/app',
  pr: 9,
  issuedAt: '2026-11-20T00:00:00.000Z',
  reviewReceipt: R0B,
  workItem: 'local-5',
  openedAt: '2026-11-19T00:00:00.000Z',
  mergedAt: '2026-11-20T00:00:00.000Z',
});
const R1 = makeReview({
  issuedAt: '2026-12-02T12:00:00.000Z',
  workItem: 'local-1',
  repo: 'acme/app',
  findingsTotal: 3,
  openHigh: 1,
  costUsd: 0.5,
});
const M1 = makeMerge({
  repo: 'acme/app',
  pr: 12,
  issuedAt: '2026-12-04T00:00:00.000Z',
  reviewReceipt: R1,
  workItem: 'local-1',
  openedAt: '2026-12-02T06:00:00.000Z',
  mergedAt: '2026-12-04T00:00:00.000Z',
});
const R2 = makeReview({
  issuedAt: '2026-12-07T00:00:00.000Z',
  workItem: 'local-2',
  repo: 'acme/app',
  findingsTotal: 2,
  openHigh: 0,
  costUsd: 1.5,
});
const R3 = makeReview({
  issuedAt: '2026-12-08T00:00:00.000Z',
  workItem: 'local-2',
  repo: 'acme/app',
  findingsTotal: 0,
  openHigh: 0,
  costUsd: 0.25,
});
const M2 = makeMerge({
  repo: 'acme/app',
  pr: 13,
  issuedAt: '2026-12-10T00:00:00.000Z',
  reviewReceipt: R3,
  workItem: 'local-2',
});

const RECEIPTS: CanonicalReceipt[] = [R0A, R0B, M0, R1, M1, R2, R3, M2];

describe('work metrics — computeWorkMetrics', () => {
  it('computes every loop metric from items, activity and signed receipts', () => {
    const report = computeWorkMetrics({ items: ITEMS, activity: ACTIVITY, receipts: RECEIPTS, now: NOW });
    expect(report.window).toEqual({
      since: null,
      until: NOW,
      days: 42.5,
      weeks: 6.07,
    });
    expect(report.totals).toEqual({
      items: 6,
      wip: 2,
      completed: 4,
      throughput: 0.66,
      issueToPrTime: { medianHours: 30, samples: 4 },
      prCycleTime: { medianHours: 42, samples: 3 },
      mergedPrs: 4,
      coveredMergedPrs: 3,
      receiptCoverage: 75,
      reviewReceipts: 5,
      findingsFixed: 4,
      reviewCostUsd: 3.25,
      costPerMergedPr: 0.8125,
    });
    expect(report.items.map((row) => row.id)).toEqual([
      'local:local-1',
      'local:local-2',
      'local:local-3',
      'local:local-4',
      'local:local-5',
      'local:local-6',
    ]);
    expect(report.items[0]).toEqual({
      id: 'local:local-1',
      externalId: 'local-1',
      title: 'Ship parser fix',
      status: 'done',
      createdAt: '2026-12-01T00:00:00.000Z',
      completedAt: '2026-12-04T00:00:00.000Z',
      pr: 'acme/app#12',
      firstPrAt: '2026-12-02T00:00:00.000Z',
      issueToPrHours: 24,
      prCycleHours: 42,
      merged: true,
      hasReviewReceipt: true,
      hasMergeDecisionReceipt: true,
      findingsFixed: 0,
      costUsd: 0.5,
    });
    expect(report.items[1]).toMatchObject({
      id: 'local:local-2',
      pr: 'acme/app#13',
      firstPrAt: '2026-12-06T12:00:00.000Z',
      issueToPrHours: 36,
      prCycleHours: 72,
      merged: true,
      hasReviewReceipt: true,
      hasMergeDecisionReceipt: true,
      findingsFixed: 2,
      costUsd: 1.75,
    });
    expect(report.items[2]).toMatchObject({
      id: 'local:local-3',
      status: 'in_progress',
      pr: null,
      firstPrAt: null,
      issueToPrHours: null,
      prCycleHours: null,
      merged: false,
      hasReviewReceipt: false,
      hasMergeDecisionReceipt: false,
      findingsFixed: 0,
      costUsd: 0,
    });
    expect(report.items[3]).toMatchObject({ id: 'local:local-4', status: 'in_review', merged: false });
    expect(report.items[4]).toMatchObject({
      id: 'local:local-5',
      pr: 'acme/app#9',
      firstPrAt: '2026-11-18T12:00:00.000Z',
      issueToPrHours: 12,
      prCycleHours: 24,
      merged: true,
      hasReviewReceipt: true,
      hasMergeDecisionReceipt: true,
      findingsFixed: 2,
      costUsd: 1,
    });
    expect(report.items[5]).toMatchObject({
      id: 'local:local-6',
      pr: 'acme/app#15',
      firstPrAt: '2026-12-12T00:00:00.000Z',
      issueToPrHours: 48,
      prCycleHours: null,
      merged: true,
      hasReviewReceipt: false,
      hasMergeDecisionReceipt: false,
      findingsFixed: 0,
      costUsd: 0,
    });
  });

  it('filters the report window with --since', () => {
    const report = computeWorkMetrics({
      items: ITEMS,
      activity: ACTIVITY,
      receipts: RECEIPTS,
      now: NOW,
      since: '2026-12-01T00:00:00.000Z',
    });
    expect(report.window).toEqual({
      since: '2026-12-01T00:00:00.000Z',
      until: NOW,
      days: 29.5,
      weeks: 4.21,
    });
    expect(report.totals).toEqual({
      items: 5,
      wip: 2,
      completed: 3,
      throughput: 0.71,
      issueToPrTime: { medianHours: 36, samples: 3 },
      prCycleTime: { medianHours: 57, samples: 2 },
      mergedPrs: 3,
      coveredMergedPrs: 2,
      receiptCoverage: 66.67,
      reviewReceipts: 3,
      findingsFixed: 2,
      reviewCostUsd: 2.25,
      costPerMergedPr: 0.75,
    });
    expect(report.items.map((row) => row.id)).toEqual([
      'local:local-1',
      'local:local-2',
      'local:local-3',
      'local:local-4',
      'local:local-6',
    ]);
  });

  it('returns zeros and empty rows when there is no data', () => {
    const report = computeWorkMetrics({ now: NOW });
    expect(report).toEqual({
      window: { since: null, until: NOW, days: 0, weeks: 1 },
      totals: {
        items: 0,
        wip: 0,
        completed: 0,
        throughput: 0,
        issueToPrTime: { medianHours: null, samples: 0 },
        prCycleTime: { medianHours: null, samples: 0 },
        mergedPrs: 0,
        coveredMergedPrs: 0,
        receiptCoverage: 0,
        reviewReceipts: 0,
        findingsFixed: 0,
        reviewCostUsd: 0,
        costPerMergedPr: 0,
      },
      items: [],
    });
    expect(renderWorkMetrics(report)).toContain('No work items.');
    expect(renderWorkMetrics(report)).toContain('receiptCoverage: 0.00% (0/0 merged PRs)');
  });

  it('reads item.pr fields and comment-only PR links', () => {
    const withPr = {
      ...item({
        id: 'local:local-7',
        title: 'Item with pr field',
        status: 'done',
        repo: 'acme/app',
        createdAt: '2026-12-01T00:00:00.000Z',
        updatedAt: '2026-12-02T00:00:00.000Z',
        completedAt: '2026-12-02T00:00:00.000Z',
      }),
      pr: 21,
    } as WorkItem;
    const withComment = item({
      id: 'local:local-8',
      title: 'Comment PR link',
      status: 'in_review',
      createdAt: '2026-12-02T00:00:00.000Z',
      comments: [{ at: '2026-12-03T00:00:00.000Z', body: 'Opened acme/app#22 for review' }],
    });
    const report = computeWorkMetrics({ items: [withPr, withComment], now: NOW });
    expect(report.totals.items).toBe(2);
    expect(report.totals.issueToPrTime).toEqual({ medianHours: 24, samples: 2 });
    expect(report.items[0]).toMatchObject({
      id: 'local:local-7',
      pr: 'acme/app#21',
      firstPrAt: '2026-12-02T00:00:00.000Z',
      issueToPrHours: 24,
      merged: true,
    });
    expect(report.items[1]).toMatchObject({
      id: 'local:local-8',
      pr: 'acme/app#22',
      firstPrAt: '2026-12-03T00:00:00.000Z',
      issueToPrHours: 24,
      merged: false,
    });
  });

  it('counts explicit findings_fixed and autofix results', () => {
    const autofixReview = makeReview({
      issuedAt: '2026-12-10T00:00:00.000Z',
      workItem: 'local-1',
      repo: 'acme/app',
      findingsTotal: 3,
      extra: {
        autofix: {
          outcomes: [{ status: 'fixed' }, { status: 'fixed' }, { status: 'bounded' }],
        },
      },
    });
    const findingsSummaryReview = makeReview({
      issuedAt: '2026-12-11T00:00:00.000Z',
      workItem: 'local-2',
      repo: 'acme/app',
      findingsTotal: 1,
      extra: {
        findings: {
          total: 1,
          by_severity: {},
          by_category: {},
          open_high: 0,
          fixed: 1,
        },
      },
    });
    const report = computeWorkMetrics({
      receipts: [autofixReview, findingsSummaryReview],
      now: NOW,
    });
    expect(report.totals.findingsFixed).toBe(3);
    expect(report.totals.reviewReceipts).toBe(2);
  });

  it('ignores unsigned receipt payloads in the ledger', () => {
    const barePayload = {
      ...(R1.payload as Record<string, unknown>),
    };
    const unsignedCanonical = { ...R1, signature: '' };
    const report = computeWorkMetrics({
      items: ITEMS,
      activity: ACTIVITY,
      receipts: [barePayload, unsignedCanonical, M1],
      now: NOW,
    });
    expect(report.totals.reviewReceipts).toBe(0);
    expect(report.totals.findingsFixed).toBe(0);
    expect(report.totals.reviewCostUsd).toBe(0);
    expect(report.totals.coveredMergedPrs).toBe(0);
    expect(report.totals.mergedPrs).toBe(4);
  });

  it('is deterministic across input ordering', () => {
    const baseline = computeWorkMetrics({ items: ITEMS, activity: ACTIVITY, receipts: RECEIPTS, now: NOW });
    const shuffled = computeWorkMetrics({
      items: [...ITEMS].reverse(),
      activity: [...ACTIVITY].reverse(),
      receipts: [...RECEIPTS].reverse(),
      now: NOW,
    });
    expect(JSON.stringify(shuffled)).toBe(JSON.stringify(baseline));
  });
});

describe('work metrics — collectWorkMetrics', () => {
  let directory: string;

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'dirgha-work-metrics-'));
  });

  afterEach(async () => {
    await rm(evidenceLedgerPath(directory), { force: true });
    await rm(directory, { recursive: true, force: true });
  });

  it('reads .dirgha/work files and the workspace evidence ledger', async () => {
    await mkdir(join(directory, '.dirgha', 'work'), { recursive: true });
    await writeFile(join(directory, '.dirgha', 'work', 'items.json'), `${JSON.stringify({ version: 1, items: ITEMS }, null, 2)}\n`, 'utf8');
    await writeFile(
      join(directory, '.dirgha', 'work', 'activity.jsonl'),
      `${ACTIVITY.map((entry) => JSON.stringify(entry)).join('\n')}\n`,
      'utf8',
    );
    const ledgerPath = evidenceLedgerPath(directory);
    await mkdir(join(ledgerPath, '..'), { recursive: true });
    await writeFile(ledgerPath, `${RECEIPTS.map((receipt) => JSON.stringify(receipt)).join('\n')}\n`, 'utf8');

    const loaded = await collectWorkMetrics({ cwd: directory, now: NOW });
    const expected = computeWorkMetrics({ items: ITEMS, activity: ACTIVITY, receipts: RECEIPTS, now: NOW });
    expect(loaded).toEqual(expected);
  });

  it('ingests .dirgha/receipts by default and --receipts files and directories', async () => {
    const defaultDir = join(directory, '.dirgha', 'receipts');
    const extraDir = join(directory, 'extra-receipts');
    await mkdir(defaultDir, { recursive: true });
    await mkdir(extraDir, { recursive: true });
    await writeFile(join(defaultDir, 'r1.json'), `${JSON.stringify(R1, null, 2)}\n`, 'utf8');
    await writeFile(join(defaultDir, 'm1.json'), `${JSON.stringify(M1, null, 2)}\n`, 'utf8');
    await writeFile(join(defaultDir, 'broken.json'), '{ not json', 'utf8');
    await writeFile(join(defaultDir, 'ignored.txt'), JSON.stringify(R2), 'utf8');
    await writeFile(join(extraDir, 'r2.json'), `${JSON.stringify(R2, null, 2)}\n`, 'utf8');
    await writeFile(join(extraDir, 'r3.json'), `${JSON.stringify(R3, null, 2)}\n`, 'utf8');
    await writeFile(join(extraDir, 'bad.json'), 'not json at all', 'utf8');
    const singleFile = join(directory, 'single.json');
    await writeFile(singleFile, `${JSON.stringify([M2], null, 2)}\n`, 'utf8');

    const defaultsOnly = await collectWorkMetrics({ cwd: directory, now: NOW });
    expect(defaultsOnly.totals.reviewReceipts).toBe(1);
    expect(defaultsOnly.totals.mergedPrs).toBe(1);
    expect(defaultsOnly.totals.coveredMergedPrs).toBe(1);
    expect(defaultsOnly.totals.receiptCoverage).toBe(100);
    expect(defaultsOnly.totals.reviewCostUsd).toBe(0.5);
    expect(defaultsOnly.totals.costPerMergedPr).toBe(0.5);
    expect(defaultsOnly.totals.findingsFixed).toBe(0);

    const withExtras = await collectWorkMetrics({
      cwd: directory,
      now: NOW,
      receiptPaths: [extraDir, singleFile, join(directory, 'missing-path')],
    });
    expect(withExtras.totals.reviewReceipts).toBe(3);
    expect(withExtras.totals.mergedPrs).toBe(2);
    expect(withExtras.totals.coveredMergedPrs).toBe(2);
    expect(withExtras.totals.receiptCoverage).toBe(100);
    expect(withExtras.totals.findingsFixed).toBe(2);
    expect(withExtras.totals.reviewCostUsd).toBe(2.25);
    expect(withExtras.totals.costPerMergedPr).toBe(1.125);
  });

  it('deduplicates receipts across the ledger, .dirgha/receipts and --receipts by payload digest', async () => {
    const duplicateReview = makeReview({
      issuedAt: '2026-12-02T12:00:00.000Z',
      workItem: 'local-1',
      repo: 'acme/app',
      findingsTotal: 3,
      openHigh: 1,
      costUsd: 0.5,
    });
    expect(duplicateReview.payload_sha256).toBe(R1.payload_sha256);
    expect(duplicateReview.signature).not.toBe(R1.signature);

    const ledgerPath = join(directory, 'ledger.jsonl');
    await writeFile(ledgerPath, `${JSON.stringify(R1)}\n${JSON.stringify(M1)}\n`, 'utf8');
    const defaultDir = join(directory, '.dirgha', 'receipts');
    await mkdir(defaultDir, { recursive: true });
    await writeFile(join(defaultDir, 'r1-copy.json'), `${JSON.stringify(duplicateReview, null, 2)}\n`, 'utf8');
    await writeFile(join(defaultDir, 'm1-copy.json'), `${JSON.stringify(M1, null, 2)}\n`, 'utf8');
    const extraFile = join(directory, 'r1-again.json');
    await writeFile(extraFile, `${JSON.stringify(R1)}\n`, 'utf8');

    const report = await collectWorkMetrics({
      cwd: directory,
      now: NOW,
      ledgerPath,
      receiptPaths: [extraFile, defaultDir],
    });
    expect(report.totals.reviewReceipts).toBe(1);
    expect(report.totals.reviewCostUsd).toBe(0.5);
    expect(report.totals.mergedPrs).toBe(1);
    expect(report.totals.coveredMergedPrs).toBe(1);
    expect(report.totals.receiptCoverage).toBe(100);
  });

  it('never throws on missing or malformed files', async () => {
    expect(await collectWorkMetrics({ cwd: directory, now: NOW })).toEqual(
      computeWorkMetrics({ now: NOW }),
    );

    await mkdir(join(directory, '.dirgha', 'work'), { recursive: true });
    await writeFile(join(directory, '.dirgha', 'work', 'items.json'), '{ not json', 'utf8');
    await writeFile(
      join(directory, '.dirgha', 'work', 'activity.jsonl'),
      'garbage\n{"item":"local-1","type":"created"}\n',
      'utf8',
    );
    const ledgerPath = join(directory, 'broken-ledger.jsonl');
    await writeFile(ledgerPath, 'not json\n{"schema":"dirgha.receipt/v1"}\n', 'utf8');

    const report = await collectWorkMetrics({ cwd: directory, now: NOW, ledgerPath });
    expect(report.totals.items).toBe(0);
    expect(report.totals.mergedPrs).toBe(0);
    expect(report.items).toEqual([]);
  });
});
