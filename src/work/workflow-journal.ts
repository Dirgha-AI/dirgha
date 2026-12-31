/**
 * work/workflow-journal.ts — the local, append-only workflow journal that
 * makes the Dirgha state machine the source of truth, independent of any
 * tracker connector.
 *
 * `.dirgha/workflow/journal.jsonl` holds one entry per transition or review;
 * `.dirgha/workflow/receipts/<payload_sha256>.json` holds the signed
 * `dirgha.receipt/v1` record. Folding the journal gives the item's current
 * workflow state, latest run, linked pull request, reviews and merge
 * decision.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { appendFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { CanonicalReceipt } from '../receipts/schema.js';
import type {
  WorkflowActor,
  WorkflowEvent,
  WorkflowMergeDecisionRecord,
  WorkflowPullRequestRef,
  WorkflowReviewRecord,
  WorkflowRunRef,
  WorkflowState,
} from './state-machine.js';
import type { WorkItemReceiptRef } from './workflow-receipt.js';

export const WORKFLOW_JOURNAL_SCHEMA = 'dirgha.work-journal-entry/v1' as const;

export function workflowDir(cwd: string): string {
  return join(cwd, '.dirgha', 'workflow');
}

export function workflowJournalPath(cwd: string): string {
  return join(workflowDir(cwd), 'journal.jsonl');
}

export function workflowReceiptsDir(cwd: string): string {
  return join(workflowDir(cwd), 'receipts');
}

export interface WorkflowJournalReceiptRef {
  kind: string;
  payload_sha256: string;
  key_id: string;
  file?: string;
}

export interface WorkflowJournalEntry {
  schema: typeof WORKFLOW_JOURNAL_SCHEMA;
  at: string;
  work_item: WorkItemReceiptRef;
  event: WorkflowEvent | 'review';
  from: WorkflowState;
  to: WorkflowState;
  actor: WorkflowActor;
  run?: WorkflowRunRef;
  pr?: WorkflowPullRequestRef;
  review?: WorkflowReviewRecord;
  merge_decision?: WorkflowMergeDecisionRecord;
  receipt?: WorkflowJournalReceiptRef;
  reason?: string;
}

export async function readWorkflowJournal(cwd: string): Promise<WorkflowJournalEntry[]> {
  let text: string;
  try {
    text = await readFile(workflowJournalPath(cwd), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  const entries: WorkflowJournalEntry[] = [];
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      entries.push(JSON.parse(trimmed) as WorkflowJournalEntry);
    } catch {
      // A truncated tail from an interrupted write never hides prior entries.
    }
  }
  return entries;
}

export async function appendWorkflowJournal(cwd: string, entry: WorkflowJournalEntry): Promise<void> {
  const path = workflowJournalPath(cwd);
  await mkdir(dirname(path), { recursive: true });
  await appendFile(path, `${JSON.stringify(entry)}\n`, 'utf8');
}

export async function writeWorkflowReceipt(cwd: string, receipt: CanonicalReceipt): Promise<string> {
  const file = join(workflowReceiptsDir(cwd), `${receipt.payload_sha256}.json`);
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, `${JSON.stringify(receipt, null, 2)}\n`, 'utf8');
  return file;
}

export interface WorkflowProjection {
  work_item_id: string;
  state?: WorkflowState;
  run?: WorkflowRunRef;
  pr?: WorkflowPullRequestRef;
  reviews: WorkflowReviewRecord[];
  merge_decision?: WorkflowMergeDecisionRecord;
  last_receipt_sha256?: string;
  entries: WorkflowJournalEntry[];
}

function matchesItem(entry: WorkflowJournalEntry, ref: string): boolean {
  const id = entry.work_item?.id;
  const external = entry.work_item?.external_id;
  return id === ref || external === ref || id === ref.replace(/^[a-z]+:/i, '');
}

/** Fold the journal into the current workflow facts for one work item. */
export function foldWorkflowJournal(entries: readonly WorkflowJournalEntry[], ref: string): WorkflowProjection {
  const projection: WorkflowProjection = { work_item_id: ref, reviews: [], entries: [] };
  for (const entry of entries) {
    if (!matchesItem(entry, ref)) continue;
    projection.entries.push(entry);
    if (entry.event !== 'review') projection.state = entry.to;
    if (entry.run) projection.run = entry.run;
    if (entry.pr) projection.pr = entry.pr;
    if (entry.review && entry.event === 'review') projection.reviews.push(entry.review);
    if (entry.merge_decision) projection.merge_decision = entry.merge_decision;
    if (entry.receipt?.payload_sha256) projection.last_receipt_sha256 = entry.receipt.payload_sha256;
  }
  return projection;
}
