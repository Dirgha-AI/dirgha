/**
 * The lanes client: one injectable seam between the view and its sources.
 *
 * The runtime-backed client reads sessions from `thread/list` and worktrees
 * from `git/worktree/list` as its primary source, so worktrees without
 * sessions still appear. Only when that RPC is unavailable does it fall back
 * to grouping from sessions and reading branch/upstream status with one
 * thread-scoped `git/status` per worktree; the snapshot carries an honest
 * `worktreeSource: "sessions"` state so the view can say so. Pull requests
 * still have no source in this build (`pullRequests: null`). A whole-load
 * failure is classified as offline or error; one worktree's failed status
 * read only marks that lane's branch facts unknown.
 *
 * Tests inject a fake client; nothing here invents a branch, a base or a PR.
 */

import type { ClientRuntime } from "../../rpc/contracts";
import { normalisePath } from "./lanesNormalise";
import {
  laneFailure,
  type LaneLoadResult,
  type LaneSessionRecord,
  type LaneSnapshot,
  type LaneWorktreeRecord,
} from "./lanesTypes";
import {
  isUnavailableWorktreeRpc,
  listRuntimeWorktrees,
  type LaneWorktreeQuery,
} from "./lanesWorktreeRpc";

export interface LanesClient {
  load(signal?: AbortSignal): Promise<LaneLoadResult>;
}

export interface RuntimeLanesOptions {
  /** Session page size; the view lists lanes, not an unbounded history. */
  limit?: number;
  /** Concurrent worktree/status reads. */
  concurrency?: number;
  /** Explicit repository root; otherwise derived from session workspaces. */
  workspacePath?: string;
}

/** Fail closed when no client was supplied (e.g. a surface without a host). */
export const unavailableLanesClient: LanesClient = {
  async load() {
    return {
      kind: "offline",
      message: "Lanes need the desktop app server; no lane source is attached.",
    };
  },
};

type LaneRuntime = Pick<ClientRuntime, "request">;

function abortError(): DOMException {
  return new DOMException("The lane load was aborted.", "AbortError");
}

async function mapLimit<T, R>(
  items: T[],
  limit: number,
  run: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const workers = Array.from(
    { length: Math.min(Math.max(1, limit), items.length) },
    async () => {
      for (;;) {
        const index = next;
        next += 1;
        if (index >= items.length) return;
        results[index] = await run(items[index]);
      }
    },
  );
  await Promise.all(workers);
  return results;
}

function sessionsFrom(threads: unknown): LaneSessionRecord[] | null {
  if (!Array.isArray(threads)) return null;
  const sessions: LaneSessionRecord[] = [];
  for (const thread of threads) {
    if (!thread || typeof thread !== "object") continue;
    const record = thread as Record<string, unknown>;
    if (typeof record.id !== "string" || !record.id.trim()) continue;
    sessions.push({
      id: record.id,
      title:
        typeof record.title === "string" && record.title.trim()
          ? record.title
          : "Untitled session",
      status: typeof record.status === "string" ? record.status : "unknown",
      worktreePath: normalisePath(record.worktreePath),
      workspacePath: normalisePath(record.workspacePath),
      updatedAt:
        typeof record.updatedAt === "string" ? record.updatedAt : null,
    });
  }
  return sessions;
}

/**
 * Read lanes through the desktop runtime. Pull request stacks stay
 * `unavailable` until the protocol exposes a pull request source.
 */
export function createRuntimeLanesClient(
  runtime: LaneRuntime,
  options: RuntimeLanesOptions = {},
): LanesClient {
  const limit = options.limit ?? 500;
  const concurrency = options.concurrency ?? 4;

  return {
    async load(signal?: AbortSignal): Promise<LaneLoadResult> {
      try {
        if (signal?.aborted) throw abortError();
        const listed = await runtime.request("thread/list", {
          includeArchived: false,
          limit,
        });
        if (signal?.aborted) throw abortError();
        const sessions = sessionsFrom(
          (listed as { threads?: unknown } | null)?.threads,
        );
        if (!sessions) {
          return {
            kind: "error",
            message: "The app server returned an unexpected session list.",
          };
        }

        const workspacePaths = [
          ...new Set(
            sessions
              .map((session) => session.workspacePath)
              .filter((path): path is string => path !== null),
          ),
        ];
        if (options.workspacePath && !workspacePaths.includes(options.workspacePath)) {
          workspacePaths.push(options.workspacePath);
        }
        const queries: LaneWorktreeQuery[] = workspacePaths.length
          ? workspacePaths.map((workspacePath) => ({ workspacePath }))
          : sessions[0]
            ? [{ threadId: sessions[0].id }]
            : [];

        let listedWorktrees: LaneWorktreeRecord[] | null = null;
        if (queries.length > 0) {
          try {
            const results = await mapLimit(queries, concurrency, (query) =>
              listRuntimeWorktrees(runtime, query),
            );
            if (signal?.aborted) throw abortError();
            listedWorktrees = results.every((result) => result !== null)
              ? results.flatMap((result) => result as LaneWorktreeRecord[])
              : null;
          } catch (error) {
            if (signal?.aborted) throw error;
            // Only "this server has no such method" falls back; an offline or
            // failed repository read is still reported as such.
            if (!isUnavailableWorktreeRpc(error)) throw error;
            listedWorktrees = null;
          }
        }

        if (listedWorktrees !== null) {
          const snapshot: LaneSnapshot = {
            sessions,
            worktrees: listedWorktrees,
            pullRequests: null,
            worktreeSource: "rpc",
          };
          return { kind: "ok", snapshot };
        }

        // Fallback: one representative session per worktree supplies git/status.
        const representative = new Map<string, string>();
        for (const session of sessions) {
          if (session.worktreePath && !representative.has(session.worktreePath)) {
            representative.set(session.worktreePath, session.id);
          }
        }
        const paths = [...representative.keys()];
        const statuses = await mapLimit(paths, concurrency, async (path) => {
          try {
            return await runtime.request("git/status", {
              threadId: representative.get(path) as string,
            });
          } catch {
            // One lane's branch facts are unknown; the rest still load.
            return null;
          }
        });
        if (signal?.aborted) throw abortError();

        const worktrees: LaneWorktreeRecord[] = paths.map((path, index) => {
          const status = statuses[index] as
            | { status?: { branch?: unknown; ahead?: unknown; behind?: unknown; detached?: unknown } }
            | null
            | undefined;
          if (!status || !status.status) {
            return {
              path,
              branch: null,
              base: null,
              ahead: null,
              behind: null,
              detached: false,
              statusKnown: false,
            };
          }
          const git = status.status;
          return {
            path,
            branch: typeof git.branch === "string" ? git.branch : null,
            // git/status reports the upstream, not a stack base. Left null
            // rather than guessed; the PR stack's bottom baseRef is shown.
            base: null,
            ahead: typeof git.ahead === "number" ? git.ahead : null,
            behind: typeof git.behind === "number" ? git.behind : null,
            detached: git.detached === true,
            statusKnown: true,
          };
        });

        const snapshot: LaneSnapshot = {
          sessions,
          worktrees,
          pullRequests: null,
          worktreeSource: "sessions",
        };
        return { kind: "ok", snapshot };
      } catch (error) {
        if (signal?.aborted) throw error;
        const failure = laneFailure(error);
        return { kind: failure.kind, message: failure.message };
      }
    },
  };
}
