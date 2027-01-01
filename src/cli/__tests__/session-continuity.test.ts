import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_CONFIG } from "../config.js";
import { runHeadless } from "../headless-run.js";
import {
  continuityFlagError,
  parseReplayLimit,
  replayFlagError,
  replayWindow,
  resolveContinuity,
} from "../session-continuity.js";
import { parseFlags } from "../flags.js";
import { createSessionStore } from "../../context/session.js";
import { MockProvider } from "../../__tests__/fixtures/mock-provider.js";
import type { StreamRequest } from "../../kernel/types.js";

class RecordingProvider extends MockProvider {
  readonly seen: string[] = [];
  async *stream(req: StreamRequest) {
    this.seen.push(JSON.stringify(req.messages));
    yield* super.stream(req);
  }
}

const savedEnv: Array<[string, string | undefined]> = [];
const cleanups: Array<() => void> = [];

function isolate(): string {
  const home = mkdtempSync(join(tmpdir(), "dirgha-continuity-"));
  for (const key of ["DIRGHA_SESSIONS_DIR", "DIRGHA_AUDIT_DIR"]) {
    savedEnv.push([key, process.env[key]]);
  }
  process.env.DIRGHA_SESSIONS_DIR = join(home, "sessions");
  process.env.DIRGHA_AUDIT_DIR = join(home, "audit");
  cleanups.push(() => rmSync(home, { recursive: true, force: true }));
  return home;
}

afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()!();
  while (savedEnv.length > 0) {
    const [key, value] = savedEnv.pop()!;
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

describe("session continuity flags", () => {
  it("rejects --continue with --session and a bare --fork", () => {
    expect(continuityFlagError({ continue: true, session: "s1" })).toContain(
      "not both",
    );
    expect(continuityFlagError({ fork: true })).toContain("--fork needs");
    expect(continuityFlagError({ fork: true, session: "s1" })).toBeUndefined();
  });

  it("resolves the latest session, a named session, and a fork copy", async () => {
    isolate();
    const store = createSessionStore();
    const older = await store.create("older");
    await older.append({
      type: "message",
      ts: new Date().toISOString(),
      message: { role: "user", content: "first question" },
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    const latest = await store.create("latest");
    await latest.append({
      type: "message",
      ts: new Date().toISOString(),
      message: { role: "user", content: "second question" },
    });

    const continued = await resolveContinuity({ continue: true }, store);
    expect(continued.ok && continued.sessionId).toBe("latest");

    const named = await resolveContinuity({ session: "older" }, store);
    expect(named.ok && named.sessionId).toBe("older");

    const forked = await resolveContinuity({ session: "older", fork: true }, store);
    expect(forked.ok).toBe(true);
    if (!forked.ok) return;
    expect(forked.sessionId).not.toBe("older");
    expect(forked.forkedFrom).toBe("older");
    const copied = await (await store.open(forked.sessionId))!.messages();
    expect(JSON.stringify(copied)).toContain("first question");
    const missing = await resolveContinuity({ session: "absent" }, store);
    expect(missing.ok).toBe(false);
  });

  it("parses the replay flags and windows the replayed history", () => {
    const parsed = parseFlags(["--no-replay", "--replay-limit", "2"]);
    expect(parsed.flags["no-replay"]).toBe(true);
    expect(parsed.flags["replay-limit"]).toBe("2");
    expect(replayFlagError({ replayLimit: "3" })).toBeUndefined();
    expect(replayFlagError({ replayLimit: "0" })).toContain("positive integer");
    expect(replayFlagError({ replayLimit: "abc" })).toContain("positive integer");
    expect(replayFlagError({})).toBeUndefined();
    expect(parseReplayLimit("2")).toBe(2);
    expect(parseReplayLimit(true)).toBeUndefined();

    const history = [
      { role: "user" as const, content: "one" },
      { role: "assistant" as const, content: "two" },
      { role: "user" as const, content: "three" },
    ];
    expect(replayWindow(history, {})).toEqual(history);
    expect(replayWindow(history, { replayLimit: 2 })).toEqual(history.slice(1));
    expect(replayWindow(history, { replayLimit: 9 })).toEqual(history);
    expect(replayWindow(history, { noReplay: true })).toEqual([]);
  });

  it("replays the continued history before the new prompt", async () => {
    const home = isolate();
    const out: string[] = [];
    const provider = new RecordingProvider([
      { type: "text", content: "continued reply" },
    ]);
    const code = await runHeadless({
      prompt: "and now the follow-up",
      cwd: home,
      config: structuredClone(DEFAULT_CONFIG),
      model: "mock-model",
      mcp: false,
      outputFormat: "stream-json",
      sessionId: "continued",
      history: [
        { role: "user", content: "earlier question" },
        { role: "assistant", content: "earlier answer" },
      ],
      provider,
      stdout: (chunk) => out.push(chunk),
      stderr: () => {},
    });
    expect(code).toBe(0);
    const text = provider.seen.join("\n");
    expect(text).toContain("earlier question");
    expect(text).toContain("earlier answer");
    expect(text).toContain("and now the follow-up");
    expect(text.indexOf("earlier question")).toBeLessThan(
      text.indexOf("and now the follow-up"),
    );
  });
});
