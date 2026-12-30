/**
 * Compaction marker contract (SANC-640 D5).
 *
 * `keptFrom` used to be written in three incompatible string shapes
 * (ISO timestamp, numeric entry index, `last-N-messages`) while replay
 * compared it lexicographically as a timestamp — dropping the whole session
 * when no SQLite snapshot existed. Markers are now typed and every legacy
 * string shape is parsed into the same shapes on read.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  SessionStore,
  parseKeptFrom,
  type SessionEntryKeptFrom,
} from "../session.js";
import { maybeCompact } from "../compaction.js";
import type { Message, Provider } from "../../kernel/types.js";
import type { Session } from "../session.js";

const dirs: string[] = [];
function store(): SessionStore {
  const dir = mkdtempSync(join(tmpdir(), "compaction-marker-test-"));
  dirs.push(dir);
  return new SessionStore(dir);
}

async function seed(
  keptFrom: SessionEntryKeptFrom,
  entryTs = "2026-01-01T00:00:03.000Z",
) {
  const s = store();
  const id = `marker-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const sess = await s.create(id);
  await sess.append({
    type: "message",
    ts: "2026-01-01T00:00:01.000Z",
    message: { role: "user", content: "m1" },
  });
  await sess.append({
    type: "message",
    ts: "2026-01-01T00:00:02.000Z",
    message: { role: "assistant", content: "m2" },
  });
  await sess.append({
    type: "compaction",
    ts: entryTs,
    keptFrom,
    summary: "summary",
  });
  await sess.append({
    type: "message",
    ts: "2026-01-01T00:00:04.000Z",
    message: { role: "user", content: "m3" },
  });
  await sess.append({
    type: "message",
    ts: "2026-01-01T00:00:05.000Z",
    message: { role: "assistant", content: "m4" },
  });
  return sess;
}

function contents(messages: Message[]): string[] {
  return messages.map((m) =>
    typeof m.content === "string" ? m.content : JSON.stringify(m.content),
  );
}

describe("compaction marker replay", () => {
  it("keeps messages at or after a typed ts marker", async () => {
    const sess = await seed({ kind: "ts", ts: "2026-01-01T00:00:03.000Z" });
    expect(contents(await sess.messages())).toEqual(["m3", "m4"]);
  });

  it("keeps messages at or after a typed entry-index marker", async () => {
    // Entry indices: m1=0, m2=1, compaction=2, m3=3, m4=4.
    const sess = await seed({ kind: "index", index: 3 });
    expect(contents(await sess.messages())).toEqual(["m3", "m4"]);
  });

  it("keeps the last N pre-compaction messages for a suffix marker", async () => {
    const sess = await seed({ kind: "suffix", count: 1 });
    expect(contents(await sess.messages())).toEqual(["m2", "m3", "m4"]);
  });

  it("parses legacy last-N-messages markers instead of dropping the session", async () => {
    const sess = await seed("last-1-messages");
    expect(contents(await sess.messages())).toEqual(["m2", "m3", "m4"]);
  });

  it("parses legacy numeric index markers", async () => {
    const sess = await seed("3");
    expect(contents(await sess.messages())).toEqual(["m3", "m4"]);
  });

  it("parses legacy ISO timestamp markers", async () => {
    const sess = await seed("2026-01-01T00:00:03.000Z");
    expect(contents(await sess.messages())).toEqual(["m3", "m4"]);
  });

  it("normalises every marker shape for getCompactionThreshold", async () => {
    expect(await (await seed({ kind: "ts", ts: "2026-01-01T00:00:03.000Z" })).getCompactionThreshold()).toBe(
      "2026-01-01T00:00:03.000Z",
    );
    expect(await (await seed({ kind: "index", index: 3 })).getCompactionThreshold()).toBe("3");
    expect(await (await seed({ kind: "suffix", count: 2 })).getCompactionThreshold()).toBe(
      "last-2-messages",
    );
    expect(parseKeptFrom(undefined, "2026-01-01T00:00:09.000Z")).toEqual({
      kind: "ts",
      ts: "2026-01-01T00:00:09.000Z",
    });
  });

  it("maybeCompact writes a typed suffix marker", async () => {
    const provider: Provider = {
      id: "fake",
      supportsTools: () => true,
      supportsThinking: () => false,
      async *stream() {
        yield { type: "text_delta", delta: "summary" } as never;
      },
    };
    const messages: Message[] = [{ role: "system", content: "you are dirgha" }];
    for (let i = 0; i < 6; i++) {
      messages.push({ role: "user", content: `question ${i} `.repeat(12) });
      messages.push({ role: "assistant", content: `answer ${i} `.repeat(12) });
    }
    const append = vi.fn().mockResolvedValue(undefined);
    const session = { append } as unknown as Session;
    await maybeCompact(
      messages,
      {
        triggerTokens: 50,
        preserveLastTurns: 2,
        summarizer: provider,
        summaryModel: "gpt-5.4",
      },
      session,
    );
    const compaction = append.mock.calls
      .map((call) => call[0] as { type?: string; keptFrom?: unknown })
      .find((entry) => entry.type === "compaction");
    // preserveLastTurns: 2 turns = the last 4 messages.
    expect(compaction?.keptFrom).toEqual({ kind: "suffix", count: 4 });
  });
});

afterEach(() => {
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
});
