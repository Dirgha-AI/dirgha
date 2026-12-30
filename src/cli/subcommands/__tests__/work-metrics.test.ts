import { generateKeyPairSync } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createWorkSubcommand } from '../work.js';
import { evidenceLedgerPath } from '../../../evidence/ledger.js';
import {
  PR_MERGE_DECISION_SCHEMA,
  PR_REVIEW_RECEIPT_SCHEMA,
  signPrMergeDecision,
  signPrReviewReceipt,
  type PrMergeDecisionPayload,
  type PrReviewReceiptPayload,
} from '../../../pr/receipt.js';
import type { CanonicalReceipt } from '../../../receipts/schema.js';
import { payloadSha256 } from '../../../receipts/canonical.js';

const NOW = '2026-12-30T12:00:00.000Z';
const KEY = generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
const KEY_ID = 'cli-metrics-key';

function makeReview(options: {
  issuedAt: string;
  workItem: string;
  repo: string;
  findingsTotal: number;
  costUsd: number;
}): CanonicalReceipt {
  const payload: PrReviewReceiptPayload = {
    schema: PR_REVIEW_RECEIPT_SCHEMA,
    base: 'main',
    head: `feat/${options.workItem}`,
    diff_sha256: 'a'.repeat(64),
    artifact_sha256: 'b'.repeat(64),
    findings: { total: options.findingsTotal, by_severity: {}, by_category: {}, open_high: 0 },
    reviewer: { kind: 'model', name: 'test-reviewer' },
    issued_at: options.issuedAt,
    work_item: { source: 'local', id: options.workItem, external_id: options.workItem },
    repo: options.repo,
    cost_usd: options.costUsd,
  };
  return signPrReviewReceipt(payload, KEY, { keyId: KEY_ID });
}

function makeMerge(options: {
  repo: string;
  pr: number;
  issuedAt: string;
  reviewReceipt: CanonicalReceipt;
  workItem: string;
  openedAt: string;
  mergedAt: string;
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
    review_receipt_sha256: payloadSha256(options.reviewReceipt.payload),
    work_item: { source: 'local', id: options.workItem, external_id: options.workItem },
  };
  (payload as unknown as Record<string, unknown>).opened_at = options.openedAt;
  (payload as unknown as Record<string, unknown>).merged_at = options.mergedAt;
  return signPrMergeDecision(payload, KEY, { keyId: KEY_ID });
}

const R0A = makeReview({
  issuedAt: '2026-11-19T12:00:00.000Z',
  workItem: 'local-3',
  repo: 'acme/app',
  findingsTotal: 4,
  costUsd: 0.5,
});
const R0B = makeReview({
  issuedAt: '2026-11-20T00:00:00.000Z',
  workItem: 'local-3',
  repo: 'acme/app',
  findingsTotal: 2,
  costUsd: 0.5,
});
const M0 = makeMerge({
  repo: 'acme/app',
  pr: 9,
  issuedAt: '2026-11-20T00:00:00.000Z',
  reviewReceipt: R0B,
  workItem: 'local-3',
  openedAt: '2026-11-19T00:00:00.000Z',
  mergedAt: '2026-11-20T00:00:00.000Z',
});
const R1 = makeReview({
  issuedAt: '2026-12-02T12:00:00.000Z',
  workItem: 'local-1',
  repo: 'acme/app',
  findingsTotal: 3,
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

const ITEMS = [
  {
    source: 'local',
    id: 'local:local-1',
    externalId: 'local-1',
    title: 'Ship parser fix',
    description: '',
    status: 'done',
    labels: [],
    acceptance: [],
    repo: 'acme/app',
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-04T00:00:00.000Z',
    completedAt: '2026-12-04T00:00:00.000Z',
    comments: [
      {
        at: '2026-12-02T00:00:00.000Z',
        author: 'dirgha',
        body: 'PR #12 linked to local:local-1: https://github.com/acme/app/pull/12',
      },
    ],
  },
  {
    source: 'local',
    id: 'local:local-2',
    externalId: 'local-2',
    title: 'Refactor query',
    description: '',
    status: 'in_progress',
    labels: [],
    acceptance: [],
    createdAt: '2026-12-08T00:00:00.000Z',
  },
  {
    source: 'local',
    id: 'local:local-3',
    externalId: 'local-3',
    title: 'Old release item',
    description: '',
    status: 'done',
    labels: [],
    acceptance: [],
    repo: 'acme/app',
    createdAt: '2026-11-18T00:00:00.000Z',
    updatedAt: '2026-11-20T00:00:00.000Z',
    completedAt: '2026-11-20T00:00:00.000Z',
  },
];

const ACTIVITY = [
  {
    at: '2026-11-18T12:00:00.000Z',
    item: 'local:local-3',
    type: 'commented',
    detail: 'PR #9 linked to local:local-3.',
  },
  {
    at: '2026-12-02T00:00:00.000Z',
    item: 'local:local-1',
    type: 'commented',
    detail: 'PR #12 linked to local:local-1: https://github.com/acme/app/pull/12',
  },
];

const RECEIPTS = [R0A, R0B, M0, R1, M1];

function captureOutput(): { stdout: string; stderr: string; clear(): void; restore(): void } {
  const out: string[] = [];
  const err: string[] = [];
  const outSpy = vi.spyOn(process.stdout, 'write').mockImplementation((chunk: unknown) => {
    out.push(String(chunk));
    return true;
  });
  const errSpy = vi.spyOn(process.stderr, 'write').mockImplementation((chunk: unknown) => {
    err.push(String(chunk));
    return true;
  });
  return {
    get stdout() {
      return out.join('');
    },
    get stderr() {
      return err.join('');
    },
    clear: () => {
      out.length = 0;
      err.length = 0;
    },
    restore: () => {
      outSpy.mockRestore();
      errSpy.mockRestore();
    },
  };
}

async function seedWork(directory: string): Promise<void> {
  await mkdir(join(directory, '.dirgha', 'work'), { recursive: true });
  await writeFile(
    join(directory, '.dirgha', 'work', 'items.json'),
    `${JSON.stringify({ version: 1, items: ITEMS }, null, 2)}\n`,
    'utf8',
  );
  await writeFile(
    join(directory, '.dirgha', 'work', 'activity.jsonl'),
    `${ACTIVITY.map((entry) => JSON.stringify(entry)).join('\n')}\n`,
    'utf8',
  );
}

async function seedLedger(directory: string, receipts: readonly CanonicalReceipt[] = RECEIPTS): Promise<void> {
  const ledgerPath = evidenceLedgerPath(directory);
  await mkdir(join(ledgerPath, '..'), { recursive: true });
  await writeFile(ledgerPath, `${receipts.map((receipt) => JSON.stringify(receipt)).join('\n')}\n`, 'utf8');
}

async function seed(directory: string): Promise<void> {
  await seedWork(directory);
  await seedLedger(directory);
}

describe('dirgha work metrics CLI', () => {
  let directory: string;
  let output: ReturnType<typeof captureOutput>;

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'dirgha-work-metrics-cli-'));
    output = captureOutput();
  });

  afterEach(async () => {
    output.restore();
    await rm(evidenceLedgerPath(directory), { force: true });
    await rm(directory, { recursive: true, force: true });
  });

  it('prints JSON metrics for all time and a --since window', async () => {
    await seed(directory);
    const cmd = createWorkSubcommand({ now: () => new Date(NOW) });

    expect(await cmd.run(['metrics', '--json'], { cwd: directory })).toBe(0);
    const allTime = JSON.parse(output.stdout) as {
      window: { since: string | null; until: string; days: number; weeks: number };
      totals: Record<string, unknown>;
      items: Array<{ id: string; pr: string | null; issueToPrHours: number | null }>;
    };
    expect(allTime.window).toEqual({ since: null, until: NOW, days: 42.5, weeks: 6.07 });
    expect(allTime.totals).toEqual({
      items: 3,
      wip: 1,
      completed: 2,
      throughput: 0.33,
      issueToPrTime: { medianHours: 18, samples: 2 },
      prCycleTime: { medianHours: 33, samples: 2 },
      mergedPrs: 2,
      coveredMergedPrs: 2,
      receiptCoverage: 100,
      reviewReceipts: 3,
      findingsFixed: 2,
      reviewCostUsd: 1.5,
      costPerMergedPr: 0.75,
    });
    expect(allTime.items.map((row) => row.id)).toEqual([
      'local:local-1',
      'local:local-2',
      'local:local-3',
    ]);
    expect(allTime.items[0]).toMatchObject({ pr: 'acme/app#12', issueToPrHours: 24 });

    output.clear();
    expect(
      await cmd.run(['metrics', '--since', '2026-12-01T00:00:00.000Z', '--json'], { cwd: directory }),
    ).toBe(0);
    const windowed = JSON.parse(output.stdout) as {
      window: { since: string | null; until: string; days: number; weeks: number };
      totals: Record<string, unknown>;
      items: Array<{ id: string }>;
    };
    expect(windowed.window).toEqual({
      since: '2026-12-01T00:00:00.000Z',
      until: NOW,
      days: 29.5,
      weeks: 4.21,
    });
    expect(windowed.totals).toEqual({
      items: 2,
      wip: 1,
      completed: 1,
      throughput: 0.24,
      issueToPrTime: { medianHours: 24, samples: 1 },
      prCycleTime: { medianHours: 42, samples: 1 },
      mergedPrs: 1,
      coveredMergedPrs: 1,
      receiptCoverage: 100,
      reviewReceipts: 1,
      findingsFixed: 0,
      reviewCostUsd: 0.5,
      costPerMergedPr: 0.5,
    });
    expect(windowed.items.map((row) => row.id)).toEqual(['local:local-1', 'local:local-2']);
  });

  it('prints a compact text summary and table', async () => {
    await seed(directory);
    const cmd = createWorkSubcommand({ now: () => new Date(NOW) });
    expect(await cmd.run(['metrics'], { cwd: directory })).toBe(0);
    const text = output.stdout;
    expect(text).toContain('Work metrics  window: all-time .. 2026-12-30T12:00:00.000Z');
    expect(text).toContain('items: 3  wip: 1  completed: 2  throughput: 0.33/week');
    expect(text).toContain('issueToPrTime: 18.00h median (2 samples)');
    expect(text).toContain('prCycleTime: 33.00h median (2 samples)');
    expect(text).toContain('receiptCoverage: 100.00% (2/2 merged PRs)');
    expect(text).toContain('findingsFixed: 2');
    expect(text).toContain('costPerMergedPr: $0.7500 (review cost $1.5000, 3 review receipts)');
    expect(text).toContain('ID');
    expect(text).toContain('local:local-1');
    expect(text).toContain('acme/app#12');
    expect(text).toContain('24.00h');
    expect(text).toContain('42.00h');
  });

  it('handles an empty workspace with zeros and no items', async () => {
    const cmd = createWorkSubcommand({ now: () => new Date(NOW) });
    expect(await cmd.run(['metrics', '--json'], { cwd: directory })).toBe(0);
    const report = JSON.parse(output.stdout) as {
      window: unknown;
      totals: Record<string, unknown>;
      items: unknown[];
    };
    expect(report.window).toEqual({ since: null, until: NOW, days: 0, weeks: 1 });
    expect(report.totals).toEqual({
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
    });
    expect(report.items).toEqual([]);

    output.clear();
    expect(await cmd.run(['metrics'], { cwd: directory })).toBe(0);
    expect(output.stdout).toContain('No work items.');
  });

  it('rejects a malformed --since date', async () => {
    const cmd = createWorkSubcommand({ now: () => new Date(NOW) });
    expect(await cmd.run(['metrics', '--since', 'not-a-date'], { cwd: directory })).toBe(1);
    expect(output.stderr).toContain("--since must be an ISO date (got 'not-a-date')");

    output.clear();
    expect(await cmd.run(['metrics', '--since', '--json'], { cwd: directory })).toBe(1);
    expect(output.stderr).toContain('work metrics --since requires an ISO date');

    output.clear();
    expect(await cmd.run(['metrics', '--receipts'], { cwd: directory })).toBe(1);
    expect(output.stderr).toContain('work metrics --receipts requires a file or directory path');
  });

  it('ingests repeatable --receipts files and directories and skips malformed files', async () => {
    await seedWork(directory);
    const receiptsDir = join(directory, 'receipts');
    await mkdir(receiptsDir, { recursive: true });
    await writeFile(join(receiptsDir, 'r1.json'), `${JSON.stringify(R1, null, 2)}\n`, 'utf8');
    await writeFile(join(receiptsDir, 'm1.json'), `${JSON.stringify(M1, null, 2)}\n`, 'utf8');
    await writeFile(join(receiptsDir, 'bad.json'), '{ broken', 'utf8');
    await writeFile(join(receiptsDir, 'notes.txt'), 'ignored', 'utf8');
    const singleFile = join(directory, 'single.json');
    await writeFile(singleFile, `${JSON.stringify([R0A, R0B, M0, R1, M1], null, 2)}\n`, 'utf8');

    const cmd = createWorkSubcommand({ now: () => new Date(NOW) });
    expect(
      await cmd.run(['metrics', '--receipts', receiptsDir, '--receipts', singleFile, '--json'], {
        cwd: directory,
      }),
    ).toBe(0);
    const report = JSON.parse(output.stdout) as {
      totals: Record<string, unknown>;
      items: Array<{ id: string; hasReviewReceipt: boolean; hasMergeDecisionReceipt: boolean }>;
    };
    expect(report.totals).toMatchObject({
      items: 3,
      wip: 1,
      completed: 2,
      throughput: 0.33,
      issueToPrTime: { medianHours: 18, samples: 2 },
      prCycleTime: { medianHours: 33, samples: 2 },
      mergedPrs: 2,
      coveredMergedPrs: 2,
      receiptCoverage: 100,
      reviewReceipts: 3,
      findingsFixed: 2,
      reviewCostUsd: 1.5,
      costPerMergedPr: 0.75,
    });
    expect(report.items.find((row) => row.id === 'local:local-1')).toMatchObject({
      hasReviewReceipt: true,
      hasMergeDecisionReceipt: true,
    });
    expect(report.items.find((row) => row.id === 'local:local-3')).toMatchObject({
      hasReviewReceipt: true,
      hasMergeDecisionReceipt: true,
    });
  });

  it('auto-reads .dirgha/receipts and deduplicates against the ledger', async () => {
    await seedWork(directory);
    await seedLedger(directory, [R1, M1]);
    const defaultDir = join(directory, '.dirgha', 'receipts');
    await mkdir(defaultDir, { recursive: true });
    const duplicateReview = makeReview({
      issuedAt: '2026-12-02T12:00:00.000Z',
      workItem: 'local-1',
      repo: 'acme/app',
      findingsTotal: 3,
      costUsd: 0.5,
    });
    expect(duplicateReview.payload_sha256).toBe(R1.payload_sha256);
    await writeFile(join(defaultDir, 'r1-copy.json'), `${JSON.stringify(duplicateReview, null, 2)}\n`, 'utf8');
    await writeFile(join(defaultDir, 'm1-copy.json'), `${JSON.stringify(M1, null, 2)}\n`, 'utf8');
    await writeFile(join(defaultDir, 'broken.json'), 'not json', 'utf8');

    const cmd = createWorkSubcommand({ now: () => new Date(NOW) });
    expect(await cmd.run(['metrics', '--json'], { cwd: directory })).toBe(0);
    const report = JSON.parse(output.stdout) as { totals: Record<string, unknown> };
    expect(report.totals).toMatchObject({
      items: 3,
      mergedPrs: 2,
      coveredMergedPrs: 1,
      receiptCoverage: 50,
      reviewReceipts: 1,
      findingsFixed: 0,
      reviewCostUsd: 0.5,
      costPerMergedPr: 0.25,
    });
  });
});
