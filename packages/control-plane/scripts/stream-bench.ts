/**
 * Stream latency harness: N concurrent SSE turns, with per-stage attribution.
 *
 * The point is attribution, not a nice number. A stubbed provider answers
 * immediately, so everything the client waits for before the first token is the
 * control plane's own work: the handler path from request entry to the upstream
 * call, plus the SQLite methods that path calls. When the stub is entered we
 * record how long the client had already been waiting — that gap is the
 * pre-token chain — and a timing proxy over the repository attributes it to
 * named methods.
 *
 * Usage:
 *   node scripts/stream-bench.ts --label baseline --streams 20
 *   node scripts/stream-bench.ts --label baseline --streams 20 --concurrency 20
 *
 * It prints one JSON object per run on the line starting with RESULT so several
 * runs can be compared without re-reading prose.
 */

import { createServer } from "node:http";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { performance } from "node:perf_hooks";
import { AsyncLocalStorage } from "node:async_hooks";
import { loadConfig } from "../src/config.ts";
import { Repository } from "../src/db/repository.ts";
import { EventBus } from "../src/events/bus.ts";
import { createApp } from "../src/app.ts";
import { newId, randomToken, sha256Hex } from "../src/lib/crypto.ts";

const args = new Map<string, string>();
for (let index = 2; index < process.argv.length; index += 2) {
  const key = (process.argv[index] ?? "").replace(/^--/, "");
  args.set(key, process.argv[index + 1] ?? "");
}
const STREAMS = Number(args.get("streams") ?? 20);
const CONCURRENCY = Number(args.get("concurrency") ?? STREAMS);
const LABEL = args.get("label") ?? "run";
const MESSAGES_PER_THREAD = Number(args.get("history") ?? 40);
const MEMORIES = Number(args.get("memories") ?? 200);

process.env.OPENAI_API_KEY = process.env.OPENAI_API_KEY ?? "stub-server-key-not-a-secret";
delete process.env.DIRGHA_CP_DEBUG;

// ── upstream stub ───────────────────────────────────────────────────────────
/**
 * Per-request context so a repository call can be attributed to the window
 * before or after the provider was actually called. The stub runs inside the
 * request's async context, so marking it there is the exact transition from
 * "control-plane work the client is waiting on" to "provider work".
 */
interface TurnContext {
  upstreamAt?: number;
}
const als = new AsyncLocalStorage<TurnContext>();

interface Upstream {
  /** performance.now() when the provider was actually called, per request. */
  arrival: number;
  requestIndex: number;
}

const arrivals: Upstream[] = [];
let requestCounter = 0;
const realFetch = globalThis.fetch;

/** SSE body: three deltas, then [DONE], delivered as fast as the runtime allows. */
function stubCompletion(): Response {
  const encoder = new TextEncoder();
  const frames = [0, 1, 2]
    .map((index) => `data: ${JSON.stringify({ choices: [{ delta: { content: `tok${index} ` } }] })}\n\n`)
    .join("");
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode(frames));
      controller.enqueue(encoder.encode("data: [DONE]\n\n"));
      controller.close();
    },
  });
  return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
}

globalThis.fetch = async (input, init) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  if (url.startsWith("https://api.openai.com/")) {
    const context = als.getStore();
    if (context && context.upstreamAt === undefined) context.upstreamAt = performance.now();
    arrivals.push({ arrival: performance.now(), requestIndex: requestCounter++ });
    return stubCompletion();
  }
  return realFetch(input, init);
};

// ── repository timing proxy ─────────────────────────────────────────────────
interface StageStat {
  method: string;
  count: number;
  totalMs: number;
  maxMs: number;
}

/** Calls made before the provider fetch are the ones a client waits on. */
const stages = new Map<string, StageStat>();
const afterStages = new Map<string, StageStat>();

function record(map: Map<string, StageStat>, method: string, elapsed: number): void {
  const stat = map.get(method) ?? { method, count: 0, totalMs: 0, maxMs: 0 };
  stat.count += 1;
  stat.totalMs += elapsed;
  stat.maxMs = Math.max(stat.maxMs, elapsed);
  map.set(method, stat);
}

function timedRepository(repo: Repository): Repository {
  return new Proxy(repo, {
    get(target, property, receiver) {
      const value = Reflect.get(target, property, receiver) as unknown;
      if (typeof value !== "function" || typeof property !== "string") return value;
      const fn = value as (...fnArgs: unknown[]) => unknown;
      return (...fnArgs: unknown[]) => {
        const preToken = als.getStore()?.upstreamAt === undefined;
        const started = performance.now();
        try {
          return fn.apply(target, fnArgs);
        } finally {
          const elapsed = performance.now() - started;
          record(preToken ? stages : afterStages, property, elapsed);
        }
      };
    },
  });
}

// ── boot the real app against a throwaway database ──────────────────────────
const dir = mkdtempSync(join(tmpdir(), "dirgha-bench-"));
const config = {
  ...loadConfig({} as NodeJS.ProcessEnv),
  dbPath: join(dir, "bench.sqlite"),
  secureCookies: false,
};
const repo = new Repository(config.dbPath);
const events = new EventBus();
const app = createApp({ config, repo: timedRepository(repo), events });
const server = createServer((request, response) => {
  als.run({}, () => void app.handle(request, response));
});
// Ephemeral ports can land on one of undici's blocked ports, so walk a small
// fixed range instead of asking the OS for whatever is free.
for (const port of [4311, 4312, 4313, 4314, 4315, 4316]) {
  const bound = await new Promise<boolean>((resolve) => {
    const onError = (): void => resolve(false);
    server.once("error", onError);
    server.listen(port, "127.0.0.1", () => {
      server.removeListener("error", onError);
      resolve(true);
    });
  });
  if (bound) break;
}
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

// ── seed one workspace, many members, one thread with real history ─────────
const nowIso = new Date().toISOString();
const workspaceId = newId("wsb");
const owner = repo.createUser({
  id: newId("usr"),
  email: `bench-owner-${randomToken(4)}@example.test`,
  name: "Owner",
  passwordHash: "bench",
  createdAt: nowIso,
});
repo.createWorkspace({
  id: workspaceId,
  name: "Bench workspace",
  slug: `bench-${randomToken(4).toLowerCase()}`,
  createdBy: owner.id,
  createdAt: nowIso,
});

const agent = repo.ensureDefaultAgents(workspaceId, nowIso)[0]!;
const thread = repo.createThread({
  id: newId("thr"),
  workspaceId,
  agentId: agent.id,
  title: "Bench thread",
  createdAt: nowIso,
});
for (let index = 0; index < MESSAGES_PER_THREAD; index += 1) {
  repo.createMessage({
    id: newId("msg"),
    threadId: thread.id,
    workspaceId,
    role: index % 2 === 0 ? "user" : "assistant",
    content: `Historical turn ${index}: the release checklist item ${index} is in progress.`,
    createdAt: new Date(Date.parse(nowIso) - (MESSAGES_PER_THREAD - index) * 60_000).toISOString(),
  });
}
for (let index = 0; index < MEMORIES; index += 1) {
  repo.createMemory({
    id: newId("mem"),
    workspaceId,
    agentId: agent.id,
    scope: "workspace",
    category: "fact",
    content: `Memory ${index}: the team keeps release notes in packages/control-plane/README.md and deploys on Fridays.`,
    sourceThreadId: thread.id,
    pinned: index % 10 === 0 ? 1 : 0,
    createdAt: nowIso,
    updatedAt: nowIso,
  });
}

interface Member {
  userId: string;
  cookie: string;
  csrf: string;
}

/** One member per stream: the free hosted quota is per user, not per workspace. */
function addMember(index: number): Member {
  const user = repo.createUser({
    id: newId("usr"),
    email: `bench-${index}-${randomToken(4)}@example.test`,
    name: `Member ${index}`,
    passwordHash: "bench",
    createdAt: nowIso,
  });
  repo.addMember({ workspaceId, userId: user.id, role: "approver", createdAt: nowIso });
  const token = randomToken(24);
  const csrf = randomToken(16);
  repo.createSession({
    id: newId("sess"),
    userId: user.id,
    tokenHash: sha256Hex(token),
    csrfHash: sha256Hex(csrf),
    createdAt: nowIso,
    expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
  });
  return { userId: user.id, cookie: `dirgha_session=${token}; dirgha_csrf=${csrf}`, csrf };
}

const members = Array.from({ length: STREAMS }, (_, index) => addMember(index));

// Warm the code path once so module-level caches and SQLite pages are not the
// thing being measured.
async function oneTurn(member: Member, index: number, measure = true): Promise<number> {
  const started = performance.now();
  const response = await fetch(`${base}/api/v1/chat/stream`, {
    method: "POST",
    headers: {
      accept: "text/event-stream",
      "content-type": "application/json",
      cookie: member.cookie,
      "x-dirgha-csrf": member.csrf,
    },
    body: JSON.stringify({
      workspaceId,
      threadId: thread.id,
      message: `Turn ${index}: summarise where the release stands.`,
      provider: "openai",
      model: "gpt-4.1-mini",
    }),
  });
  if (response.status !== 200) {
    throw new Error(`stream ${index} answered ${response.status}: ${await response.text()}`);
  }
  if (!response.body) throw new Error("no body");
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let firstTokenAt: number | undefined;
  for (;;) {
    const { done, value } = await reader.read();
    if (value) {
      buffer += decoder.decode(value, { stream: true });
      if (!firstTokenAt && /event: token/.test(buffer)) firstTokenAt = performance.now();
    }
    if (done) break;
  }
  await reader.cancel().catch(() => undefined);
  if (!firstTokenAt) throw new Error(`stream ${index} produced no token frame`);
  return measure ? firstTokenAt - started : 0;
}

await oneTurn(members[0]!, 0, false);

// ── the measured run ───────────────────────────────────────────────────────
stages.clear();
afterStages.clear();
arrivals.length = 0;
requestCounter = 0;
const sends: number[] = [];
const ttfts: number[] = [];

async function batch(): Promise<void> {
  const inBatch = Math.min(CONCURRENCY, members.length);
  for (let start = 0; start < STREAMS; start += inBatch) {
    const slice = members.slice(start, start + inBatch);
    const batchStart = performance.now();
    await Promise.all(
      slice.map(async (member, offset) => {
        sends.push(batchStart);
        ttfts.push(await oneTurn(member, start + offset));
      }),
    );
  }
}

await batch();

const upstreamGaps = ttfts.map((ttft, index) => {
  const arrival = arrivals[index]?.arrival;
  return arrival === undefined ? null : arrival - (sends[index] as number);
});

function percentile(values: number[], fraction: number): number {
  const sorted = [...values].sort((a, b) => a - b);
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(fraction * sorted.length) - 1));
  return sorted[index] as number;
}

function stats(values: number[]): Record<string, number> {
  return {
    n: values.length,
    min: Number(Math.min(...values).toFixed(1)),
    p50: Number(percentile(values, 0.5).toFixed(1)),
    p95: Number(percentile(values, 0.95).toFixed(1)),
    max: Number(Math.max(...values).toFixed(1)),
  };
}

const gaps = upstreamGaps.filter((value): value is number => value !== null);
const afterRows = [...afterStages.values()].sort((a, b) => b.totalMs - a.totalMs).slice(0, 6).map((stat) => ({
  method: stat.method,
  calls: stat.count,
  totalMs: Number(stat.totalMs.toFixed(1)),
}));

const stageRows = [...stages.values()]
  .sort((a, b) => b.totalMs - a.totalMs)
  .slice(0, 14)
  .map((stat) => ({
    method: stat.method,
    calls: stat.count,
    totalMs: Number(stat.totalMs.toFixed(1)),
    meanMs: Number((stat.totalMs / stat.count).toFixed(3)),
    maxMs: Number(stat.maxMs.toFixed(1)),
  }));

console.log(
  `RESULT ${JSON.stringify({
    label: LABEL,
    streams: STREAMS,
    concurrency: CONCURRENCY,
    history: MESSAGES_PER_THREAD,
    memories: MEMORIES,
    firstToken: stats(ttfts),
    handlerToUpstream: stats(gaps),
    preTokenStages: stageRows,
    postTokenStages: afterRows,
  })}`,
);

server.close();
repo.close();
