import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { searchSessionTranscripts } from "../session-search.js";

const TS = "2026-12-01T00:00:00.000Z";

function session(id: string, title: string, messages: string[]): string {
  return [
    JSON.stringify({ type: "title", ts: TS, title }),
    ...messages.map((content) =>
      JSON.stringify({ type: "message", ts: TS, message: { role: "user", content } }),
    ),
  ].join("\n") + "\n";
}

describe("session transcript search", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "session-search-"));
    await writeFile(join(dir, "alpha.jsonl"), session("alpha", "Alpha", ["fix the parser bug", "parser bug again"]));
    await writeFile(join(dir, "beta.jsonl"), session("beta", "Beta", ["unrelated work"]));
    await writeFile(join(dir, "gamma.jsonl"), session("gamma", "Gamma", ["the ledger reconciliation fix"]));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("returns matching sessions with id, title, score and a snippet", async () => {
    const hits = await searchSessionTranscripts("parser bug", { directory: dir });
    expect(hits.map((hit) => hit.id)).toEqual(["alpha"]);
    expect(hits[0]!.title).toBe("Alpha");
    expect(hits[0]!.snippet).toContain("parser bug");
    expect(hits[0]!.score).toBeGreaterThan(0);
  });

  it("requires every query token and ranks by match count", async () => {
    await writeFile(join(dir, "delta.jsonl"), session("delta", "Delta", ["parser fix only"]));
    const hits = await searchSessionTranscripts("parser bug", { directory: dir });
    expect(hits.map((hit) => hit.id)).toEqual(["alpha"]);
    expect(await searchSessionTranscripts("nothing here", { directory: dir })).toEqual([]);
  });

  it("is case-insensitive and bounded by the requested limit", async () => {
    await writeFile(join(dir, "delta.jsonl"), session("delta", "Delta", ["parser fix"]));
    const limited = await searchSessionTranscripts("PARSER", { directory: dir, limit: 1 });
    expect(limited).toHaveLength(1);
    const all = await searchSessionTranscripts("PARSER", { directory: dir, limit: 50 });
    expect(all.length).toBe(2);
  });

  it("returns nothing for an empty query", async () => {
    expect(await searchSessionTranscripts("   ", { directory: dir })).toEqual([]);
  });

  it("tolerates a corrupt transcript line", async () => {
    await writeFile(join(dir, "corrupt.jsonl"), `${JSON.stringify({ type: "title", ts: TS, title: "Broken" })}\n{not json\n`);
    const hits = await searchSessionTranscripts("broken", { directory: dir });
    expect(hits.map((hit) => hit.id)).toEqual([]);
  });
});
