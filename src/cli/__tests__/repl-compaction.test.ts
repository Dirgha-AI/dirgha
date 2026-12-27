/**
 * REPL-level end-to-end compaction.
 *
 * Drives the real `runInteractive` loop with a fake terminal (stdin/stdout
 * streams), a fake provider registered through the custom-provider map and a
 * real on-disk session store. Proves:
 *   - crossing the output-budget-derived threshold (context window minus the
 *     reserve the next answer needs) compacts automatically, prints the
 *     notice, records a `compaction` entry and keeps working afterwards
 *     without re-summarising the same prefix on the next turn;
 *   - `/compact` forces the same contract on demand.
 */

import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { PassThrough } from "node:stream";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  AgentEvent,
  Message,
  Provider,
  StreamRequest,
} from "../../kernel/types.js";
import {
  CUSTOM_PROVIDERS,
  type CustomProvider,
} from "../../providers/custom-provider.js";
import { ProviderRegistry } from "../../providers/index.js";
import { createToolRegistry } from "../../tools/registry.js";
import { createSessionStore, type SessionStore } from "../../context/session.js";
import { DEFAULT_CONFIG, type DirghaConfig } from "../config.js";
import { runInteractive, type InteractiveOptions } from "../interactive.js";

const MODEL = "repltest/fake-model";
const SUMMARY =
  "<state_snapshot><overall_goal>REPL compaction goal</overall_goal></state_snapshot>";

interface ProviderState {
  requests: StreamRequest[];
  agentRequests: StreamRequest[];
  summaryCalls: number;
}

function createFakeProvider(state: ProviderState): Provider {
  return {
    id: "fake",
    supportsTools: () => true,
    supportsThinking: () => false,
    async *stream(req: StreamRequest): AsyncIterable<AgentEvent> {
      state.requests.push(req);
      const first = req.messages[0];
      const isSummary =
        first?.role === "system" &&
        typeof first.content === "string" &&
        first.content.includes("specialized system component");
      if (isSummary) {
        state.summaryCalls += 1;
        yield { type: "text_delta", delta: SUMMARY };
        return;
      }
      state.agentRequests.push(req);
      const lastUser = [...req.messages]
        .reverse()
        .find((m) => m.role === "user");
      const text =
        typeof lastUser?.content === "string"
          ? lastUser.content.replace(/\s+/g, " ").slice(0, 40)
          : "structured";
      yield { type: "text_start" };
      yield { type: "text_delta", delta: `reply:${text}` };
      yield { type: "text_end" };
      yield { type: "usage", inputTokens: 10, outputTokens: 5 };
    },
  };
}

function countPrompts(output: string): number {
  return output.split("> ").length - 1;
}

async function waitFor(
  predicate: () => boolean,
  label: string,
  timeoutMs = 15_000,
): Promise<void> {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) {
      throw new Error(`timed out waiting for ${label}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  // Let the async handler finish its finally block before the next line.
  await new Promise((resolve) => setImmediate(resolve));
}

interface ReplHarness {
  output: () => string;
  feed: (line: string) => Promise<void>;
  close: () => Promise<void>;
}

interface HarnessOptions {
  config?: Partial<DirghaConfig>;
  initialMessages?: Message[];
  sessions: SessionStore;
  cwd: string;
  providerState: ProviderState;
}

async function startRepl(opts: HarnessOptions): Promise<ReplHarness> {
  const input = new PassThrough();
  const chunks: string[] = [];
  const stdinSpy = vi
    .spyOn(process, "stdin", "get")
    .mockReturnValue(input as unknown as typeof process.stdin);
  const stdoutSpy = vi
    .spyOn(process.stdout, "write")
    .mockImplementation((chunk: unknown) => {
      chunks.push(String(chunk));
      return true;
    });
  const stderrSpy = vi
    .spyOn(process.stderr, "write")
    .mockImplementation((chunk: unknown) => {
      chunks.push(String(chunk));
      return true;
    });
  const exitSpy = vi
    .spyOn(process, "exit")
    .mockImplementation((() => undefined) as never);
  const sigintBefore = new Set(process.listeners("SIGINT"));
  const sigtermBefore = new Set(process.listeners("SIGTERM"));

  const provider = createFakeProvider(opts.providerState);
  CUSTOM_PROVIDERS.set("repltest", provider as unknown as CustomProvider);

  const config: DirghaConfig = {
    ...DEFAULT_CONFIG,
    model: MODEL,
    cheapModel: MODEL,
    summaryModel: MODEL,
    maxTurns: 4,
    screenReaderMode: true,
    kbAutoInject: false,
    autoMemory: false,
    skills: { enabled: false },
    compaction: { triggerTokens: 100, preserveLastTurns: 1 },
    ...opts.config,
  };
  const interactiveOpts: InteractiveOptions = {
    registry: createToolRegistry([]),
    providers: new ProviderRegistry(),
    sessions: opts.sessions,
    config,
    cwd: opts.cwd,
    ...(opts.initialMessages ? { initialMessages: opts.initialMessages } : {}),
  };

  await runInteractive(interactiveOpts);
  await waitFor(() => countPrompts(chunks.join("")) >= 1, "initial prompt");

  const close = async (): Promise<void> => {
    input.end();
    await new Promise((resolve) => setImmediate(resolve));
    for (const listener of process.listeners("SIGINT")) {
      if (!sigintBefore.has(listener)) process.removeListener("SIGINT", listener);
    }
    for (const listener of process.listeners("SIGTERM")) {
      if (!sigtermBefore.has(listener)) {
        process.removeListener("SIGTERM", listener);
      }
    }
    exitSpy.mockRestore();
    stderrSpy.mockRestore();
    stdoutSpy.mockRestore();
    stdinSpy.mockRestore();
    CUSTOM_PROVIDERS.delete("repltest");
  };

  return {
    output: () => chunks.join(""),
    async feed(line: string): Promise<void> {
      const before = countPrompts(chunks.join(""));
      input.write(`${line}\n`);
      await waitFor(
        () => countPrompts(chunks.join("")) >= before + 1,
        `prompt after: ${line}`,
      );
    },
    close,
  };
}

/** Read the one session's JSONL entries from the store directory. */
function sessionEntries(
  sessions: SessionStore,
): Array<Record<string, unknown>> {
  const dir = sessions.directory;
  const file = readdirSync(dir).find((name) => name.endsWith(".jsonl"));
  if (!file) throw new Error("no session file written");
  return readFileSync(join(dir, file), "utf8")
    .split("\n")
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

/**
 * Enough history that its token estimate crosses the production threshold for
 * an unknown model at the 64k default window: reserve 8,192 + 2,048 = 10,240,
 * threshold 53,760 tokens (~215k chars).
 */
function seededHistory(): Message[] {
  const messages: Message[] = [];
  for (let i = 0; i < 5; i += 1) {
    messages.push({
      role: "user",
      content: `seed-question-${i} ${"x".repeat(30_000)}`,
    });
    messages.push({
      role: "assistant",
      content: `seed-answer-${i} ${"y".repeat(30_000)}`,
    });
  }
  return messages;
}

describe("REPL compaction end-to-end", () => {
  let dir: string;
  let sessions: SessionStore;
  let providerState: ProviderState;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "dirgha-repl-compact-"));
    sessions = createSessionStore({ directory: join(dir, "sessions") });
    providerState = { requests: [], agentRequests: [], summaryCalls: 0 };
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  afterAll(() => {
    vi.restoreAllMocks();
  });

  it("compacts automatically at the output-budget-derived threshold and keeps the conversation going", async () => {
    const repl = await startRepl({
      sessions,
      cwd: dir,
      providerState,
      initialMessages: seededHistory(),
    });
    try {
      await repl.feed("auto question");
      // The transcript shows the notice exactly once.
      expect(repl.output()).toContain("[context compacted]");

      // The first agent request is the compacted view: summary present,
      // the oldest seeded turn gone.
      const firstAgent = providerState.agentRequests[0];
      const firstSent = JSON.stringify(firstAgent.messages);
      expect(firstSent).toContain(SUMMARY);
      expect(firstSent).not.toContain("seed-question-0");

      // The conversation continues: a second turn is answered.
      await repl.feed("second question");
      expect(repl.output()).toContain("reply:second question");

      // The second turn did NOT re-summarise the same prefix (the REPL
      // history stayed on the compacted view): one compaction = two
      // summariser passes (summary + verify), not four.
      expect(providerState.summaryCalls).toBe(2);
      expect(repl.output().split("[context compacted]").length - 1).toBe(1);

      // Stored entries carry the compaction record with an honest trigger.
      const entries = sessionEntries(sessions);
      const compactions = entries.filter((e) => e["type"] === "compaction");
      expect(compactions).toHaveLength(1);
      expect(compactions[0]).toMatchObject({
        type: "compaction",
        trigger: "threshold",
      });
      expect(String(compactions[0]["summary"])).toContain(SUMMARY);
      expect(Number(compactions[0]["tokensAfter"])).toBeLessThan(
        Number(compactions[0]["tokensBefore"]),
      );
      // Messages produced after the compaction are stored too.
      const afterCompaction = entries.slice(entries.indexOf(compactions[0]) + 1);
      expect(
        afterCompaction.some(
          (e) =>
            e["type"] === "message" &&
            JSON.stringify(e["message"]).includes("reply:auto question"),
        ),
      ).toBe(true);
    } finally {
      await repl.close();
    }
  });

  it("compacts on demand through /compact", async () => {
    const repl = await startRepl({
      sessions,
      cwd: dir,
      providerState,
      initialMessages: [
        { role: "user", content: `manual-question ${"a".repeat(2_000)}` },
        { role: "assistant", content: `manual-answer ${"b".repeat(2_000)}` },
        { role: "user", content: "manual follow-up" },
      ],
    });
    try {
      await repl.feed("/compact");
      expect(repl.output()).toContain("compacted");

      // Next turn runs on the compacted history.
      await repl.feed("after manual compact");
      const lastAgent =
        providerState.agentRequests[providerState.agentRequests.length - 1];
      const sent = JSON.stringify(lastAgent.messages);
      expect(sent).toContain(SUMMARY);
      expect(sent).toContain("after manual compact");

      const entries = sessionEntries(sessions);
      const compactions = entries.filter((e) => e["type"] === "compaction");
      expect(compactions).toHaveLength(1);
      expect(compactions[0]).toMatchObject({
        type: "compaction",
        trigger: "manual",
      });
      expect(Number(compactions[0]["tokensAfter"])).toBeLessThan(
        Number(compactions[0]["tokensBefore"]),
      );
    } finally {
      await repl.close();
    }
  });
});
