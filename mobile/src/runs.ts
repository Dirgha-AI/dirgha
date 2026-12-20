/**
 * Session/run list store fed by the resumable SSE stream.
 *
 * Keeps the live status of runs in one place so the list and diff views can be
 * re-rendered from a snapshot. Applies its own event-key guard in addition to
 * the SSE client's dedupe, so a replayed snapshot cannot double-apply.
 */

import type { SseEvent } from "./sse";
import { sseEventCursor, sseEventKey } from "./sse";

export type RunStatus =
  | "queued"
  | "running"
  | "waiting_approval"
  | "succeeded"
  | "failed"
  | "cancelled";

export const RUN_STATUSES: readonly RunStatus[] = [
  "queued",
  "running",
  "waiting_approval",
  "succeeded",
  "failed",
  "cancelled",
];

export interface RunSummary {
  id: string;
  title: string;
  status: RunStatus;
  updatedAt: string;
  branch?: string;
  additions?: number;
  deletions?: number;
  lastEventId?: string;
}

export interface RunStoreSnapshot {
  runs: RunSummary[];
  lastEventId: string | null;
  stale: boolean;
}

export interface RunListFilter {
  status?: RunStatus | "all";
  query?: string;
}

export interface RunStore {
  getSnapshot(): RunStoreSnapshot;
  list(filter?: RunListFilter): RunSummary[];
  getRun(id: string): RunSummary | undefined;
  applyEvent(event: SseEvent): boolean;
  setOnline(online: boolean): void;
  setRuns(runs: RunSummary[]): void;
  subscribe(listener: (snapshot: RunStoreSnapshot) => void): () => void;
}

interface RunEventPayload {
  runId?: unknown;
  id?: unknown;
  title?: unknown;
  status?: unknown;
  updatedAt?: unknown;
  branch?: unknown;
  additions?: unknown;
  deletions?: unknown;
  run?: unknown;
}

function isRunStatus(value: unknown): value is RunStatus {
  return typeof value === "string" && (RUN_STATUSES as readonly string[]).includes(value);
}

function asFiniteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function cloneRun(run: RunSummary): RunSummary {
  return { ...run };
}

function cloneSnapshot(snapshot: RunStoreSnapshot): RunStoreSnapshot {
  return {
    runs: snapshot.runs.map(cloneRun),
    lastEventId: snapshot.lastEventId,
    stale: snapshot.stale,
  };
}

function parsePayload(event: SseEvent): Record<string, unknown> | null {
  if (!event.data) return null;
  try {
    const parsed: unknown = JSON.parse(event.data);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const record = parsed as Record<string, unknown>;
    const nested = record.run;
    if (nested && typeof nested === "object" && !Array.isArray(nested)) {
      return { ...record, ...(nested as Record<string, unknown>) };
    }
    return record;
  } catch {
    return null;
  }
}

export interface RunStoreOptions {
  now?: () => number;
  maxSeenEvents?: number;
}

export function createRunStore(
  initialRuns: RunSummary[] = [],
  options: RunStoreOptions = {},
): RunStore {
  const now = options.now ?? (() => Date.now());
  const maxSeenEvents = Math.max(1, options.maxSeenEvents ?? 2048);
  let runs: RunSummary[] = initialRuns.map(cloneRun);
  let lastEventId: string | null = null;
  let stale = false;
  const listeners = new Set<(snapshot: RunStoreSnapshot) => void>();
  const seen = new Map<string, true>();

  const snapshot = (): RunStoreSnapshot => ({
    runs: runs.map(cloneRun),
    lastEventId,
    stale,
  });

  const emit = () => {
    const current = snapshot();
    for (const listener of [...listeners]) listener(cloneSnapshot(current));
  };

  const findIndex = (id: string) => runs.findIndex((run) => run.id === id);

  return {
    getSnapshot: snapshot,

    list(filter = {}) {
      const status = filter.status && filter.status !== "all" ? filter.status : null;
      const query = filter.query?.trim().toLowerCase() ?? "";
      return runs
        .filter((run) => (status ? run.status === status : true))
        .filter((run) =>
          query
            ? run.title.toLowerCase().includes(query) ||
              run.id.toLowerCase().includes(query) ||
              (run.branch?.toLowerCase().includes(query) ?? false)
            : true,
        )
        .map(cloneRun);
    },

    getRun(id) {
      const run = runs.find((candidate) => candidate.id === id);
      return run ? cloneRun(run) : undefined;
    },

    applyEvent(event) {
      const key = sseEventKey(event);
      if (key !== null && seen.has(key)) return false;
      const payload = parsePayload(event) as RunEventPayload | null;
      if (!payload) return false;

      const runIdCandidate = payload.runId ?? payload.id;
      const runId =
        typeof runIdCandidate === "string" && runIdCandidate.length > 0
          ? runIdCandidate
          : typeof runIdCandidate === "number"
            ? String(runIdCandidate)
            : null;
      if (!runId) return false;

      const type = event.event ?? "message";
      const isRunEvent =
        type.startsWith("run.") ||
        type === "message" ||
        payload.status !== undefined ||
        payload.title !== undefined;
      if (!isRunEvent) return false;

      if (key !== null) {
        seen.set(key, true);
        while (seen.size > maxSeenEvents) {
          const oldest = seen.keys().next().value;
          if (oldest === undefined) break;
          seen.delete(oldest);
        }
      }

      const cursor = sseEventCursor(event);
      if (cursor !== null) lastEventId = cursor;

      const index = findIndex(runId);
      const existing = index >= 0 ? runs[index] : undefined;
      const status = isRunStatus(payload.status)
        ? payload.status
        : existing?.status ?? "queued";
      const title =
        typeof payload.title === "string" && payload.title.length > 0
          ? payload.title
          : existing?.title ?? `Run ${runId}`;
      const updatedAt =
        typeof payload.updatedAt === "string" && payload.updatedAt.length > 0
          ? payload.updatedAt
          : new Date(now()).toISOString();

      const next: RunSummary = {
        id: runId,
        title,
        status,
        updatedAt,
        branch:
          typeof payload.branch === "string" && payload.branch.length > 0
            ? payload.branch
            : existing?.branch,
        additions: asFiniteNumber(payload.additions) ?? existing?.additions,
        deletions: asFiniteNumber(payload.deletions) ?? existing?.deletions,
        lastEventId: cursor ?? existing?.lastEventId,
      };

      if (index >= 0) runs = runs.map((run, i) => (i === index ? next : run));
      else runs = [...runs, next];
      emit();
      return true;
    },

    setOnline(online) {
      const nextStale = !online;
      if (nextStale === stale) return;
      stale = nextStale;
      emit();
    },

    setRuns(nextRuns) {
      runs = nextRuns.map(cloneRun);
      emit();
    },

    subscribe(listener) {
      listeners.add(listener);
      listener(cloneSnapshot(snapshot()));
      return () => {
        listeners.delete(listener);
      };
    },
  };
}
