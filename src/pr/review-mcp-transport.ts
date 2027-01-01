/* Licensed under the Apache License, Version 2.0. */
/**
 * Production dependencies for the read-only pull-request review MCP server.
 * Every forge operation is an explicitly GET-only `gh api` call. The
 * transports are also the seam used by the in-repo MCP test adapter.
 */
import { execCommandRunner, type CommandRunner } from "../git/runner.js";
import type { ReviewMcpDeps } from "../review/mcp.js";

const REPOSITORY = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const DIAGNOSTIC_LIMIT = 512;
const FORGE_READ_TIMEOUT_MS = 10_000;
// execFile captures before our JSON-size guard; bound capture as well as output.
const FORGE_CAPTURE_BYTES = 65_536;

export function validateRepositoryRepository(repo: unknown): string {
  if (typeof repo !== "string" || !REPOSITORY.test(repo)) {
    throw new Error("repo must be an owner/repository selector");
  }
  return repo;
}

function bytes(value: string): number {
  return Buffer.byteLength(value, "utf8");
}

/** Read and parse one real forge response, without writing review state. */
export async function readReviewForgeJson(
  endpoint: string,
  cwd: string,
  maxResponseBytes = 64 * 1024,
  runner: CommandRunner = execCommandRunner,
): Promise<unknown> {
  const result = await runner("gh", ["api", "--method", "GET", endpoint], {
    cwd,
    timeoutMs: FORGE_READ_TIMEOUT_MS,
    maxBuffer: Math.min(maxResponseBytes + 1, FORGE_CAPTURE_BYTES),
  });
  if (result.exitCode !== 0) {
    const diagnostics = (result.stderr || "The forge read request failed").trim();
    throw new Error(`Forge read failed (exit ${result.exitCode}): ${diagnostics.slice(0, DIAGNOSTIC_LIMIT)}`);
  }
  if (bytes(result.stdout) > maxResponseBytes) {
    throw new Error(`Forge read response exceeds its ${maxResponseBytes}-byte bound`);
  }
  try {
    return JSON.parse(result.stdout) as unknown;
  } catch {
    throw new Error("Forge read returned invalid JSON");
  }
}

/** Resolve the forge from the working repository; an explicit repo skips this call. */
export async function resolveReviewForgeRepository(
  cwd: string,
  repo?: string,
  runner: CommandRunner = execCommandRunner,
): Promise<string> {
  if (repo !== undefined) return validateRepositoryRepository(repo);
  const result = await runner("gh", ["repo", "view", "--json", "nameWithOwner"], {
    cwd,
    timeoutMs: FORGE_READ_TIMEOUT_MS,
    maxBuffer: FORGE_CAPTURE_BYTES,
  });
  if (result.exitCode !== 0) {
    throw new Error("Could not resolve a repository; provide repo as owner/repository");
  }
  let payload: unknown;
  try {
    payload = JSON.parse(result.stdout);
  } catch {
    throw new Error("Forge repository resolution returned invalid JSON");
  }
  if (typeof payload !== "object" || payload === null || Array.isArray(payload)) {
    throw new Error("Forge repository resolution returned an invalid selector");
  }
  return validateRepositoryRepository((payload as { nameWithOwner?: unknown }).nameWithOwner);
}

interface ReviewRecord { id: string; kind: "review" | "review-comment"; pr: number; record: Record<string, unknown> }

const FORGE_PAGE_SIZE = 100;
// At most 1,000 records of each kind (2,000 total), plus one bounded probe
// per kind if needed to distinguish exactly-full pages from hidden remainder.
const FORGE_RECORD_LIMIT = 1_000;

function parseReviewRecord(value: unknown, kind: ReviewRecord["kind"], pr: number): ReviewRecord {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("Forge PR review read returned an invalid record");
  }
  const id = (value as { id?: unknown }).id;
  if ((typeof id !== "string" && typeof id !== "number") || !/^[A-Za-z0-9_-]+$/.test(String(id))) {
    throw new Error("Forge PR review record has an invalid identifier");
  }
  const record = value as Record<string, unknown>;
  const prNumber = record.pull_request_url ?? record.issue_url;
  if (kind === "review-comment" && (typeof prNumber !== "string" || !prNumber.endsWith(`/pulls/${pr}`))) {
    throw new Error("Forge PR review comment does not belong to the requested PR");
  }
  // Namespace the adapter id to distinguish reviews from inline comments,
  // while leaving the original server id unchanged inside the raw record.
  return { id: `${kind}:${String(id)}`, kind, pr, record };
}

async function readReviewRecordPages(
  prefix: string,
  kind: ReviewRecord["kind"],
  pr: number,
  cwd: string,
  runner: CommandRunner,
): Promise<ReviewRecord[]> {
  const rows: ReviewRecord[] = [];
  for (let page = 1; page <= FORGE_RECORD_LIMIT / FORGE_PAGE_SIZE + 1; page += 1) {
    const resource = kind === "review" ? "reviews" : "comments";
    const result = await readReviewForgeJson(
      `${prefix}/${resource}?per_page=${FORGE_PAGE_SIZE}&page=${page}`,
      cwd,
      64 * 1024,
      runner,
    );
    if (!Array.isArray(result)) throw new Error("Forge PR review read returned an invalid record list");
    if (rows.length + result.length > FORGE_RECORD_LIMIT) {
      throw new Error(`Forge PR ${kind} read exceeds its ${FORGE_RECORD_LIMIT}-record truncation bound; refusing to return an incomplete inventory`);
    }
    rows.push(...result.map((value) => parseReviewRecord(value, kind, pr)));
    if (result.length < FORGE_PAGE_SIZE) return rows;
  }
  throw new Error(`Forge PR ${kind} read reached its pagination bound without a complete result`);
}

async function listReviewRecords(pr: number, cwd: string, runner: CommandRunner): Promise<ReviewRecord[]> {
  const repo = await resolveReviewForgeRepository(cwd, undefined, runner);
  const prefix = `/repos/${repo}/pulls/${pr}`;
  const [reviews, comments] = await Promise.all([
    readReviewRecordPages(prefix, "review", pr, cwd, runner),
    readReviewRecordPages(prefix, "review-comment", pr, cwd, runner),
  ]);
  return [...reviews, ...comments];
}

export function productionReviewMcpDeps(cwd: string, runner: CommandRunner = execCommandRunner): ReviewMcpDeps {
  return {
    listReviews: (pr) => listReviewRecords(pr, cwd, runner),
    getReview: async (pr, id) => {
      const match = /^(review|review-comment):([A-Za-z0-9_-]+)$/.exec(id);
      if (!match) return undefined;
      const kind = match[1] as ReviewRecord["kind"];
      const repo = await resolveReviewForgeRepository(cwd, undefined, runner);
      const endpoint = kind === "review"
        ? `/repos/${repo}/pulls/${pr}/reviews/${match[2]}`
        : `/repos/${repo}/pulls/comments/${match[2]}`;
      const record = await readReviewForgeJson(endpoint, cwd, 64 * 1024, runner);
      return parseReviewRecord(record, kind, pr);
    },
  };
}
