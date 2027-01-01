import { afterEach, describe, expect, it, vi } from "vitest";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  createDefaultGuardFixture,
  GUARD_TEST_MODEL_PREFIX,
  type DefaultGuardFixture,
} from "../../../__tests__/fixtures/guard-default-entrypoint.js";
import { MockProvider, type ScriptStep } from "../../../__tests__/fixtures/mock-provider.js";
import {
  CUSTOM_PROVIDERS,
  type CustomProvider,
} from "../../../providers/custom-provider.js";
import { createSessionStore } from "../../../context/session.js";
import { resumeSubcommand } from "../resume.js";

const MODEL = `${GUARD_TEST_MODEL_PREFIX}/mock`;
const fixtures: DefaultGuardFixture[] = [];

interface ToolEndEvent {
  type: "tool_exec_end";
  output: string;
  isError: boolean;
}

afterEach(() => {
  CUSTOM_PROVIDERS.delete(GUARD_TEST_MODEL_PREFIX);
  while (fixtures.length > 0) fixtures.pop()!.restore();
  vi.restoreAllMocks();
});

function fixture(): DefaultGuardFixture {
  const created = createDefaultGuardFixture();
  fixtures.push(created);
  mkdirSync(join(created.cwd, ".dirgha"), { recursive: true });
  writeFileSync(
    join(created.cwd, ".dirgha", "permissions.json"),
    JSON.stringify({
      rules: [
        {
          id: "project-deny-blocked",
          action: "write",
          resource: "blocked.txt",
          effect: "deny",
          reason: "blocked by project policy",
        },
      ],
    }),
    "utf8",
  );
  return created;
}

async function seedInterruptedSession(): Promise<string> {
  const id = "interrupted-non-tty-resume";
  const session = await createSessionStore().create(id);
  await session.append({
    type: "message",
    ts: "2027-01-01T00:00:00.000Z",
    message: { role: "user", content: "start the interrupted task" },
  });
  await session.append({
    type: "message",
    ts: "2027-01-01T00:00:01.000Z",
    message: { role: "assistant", content: "working on it" },
  });
  session.close();
  appendFileSync(
    join(process.env.HOME!, ".dirgha", "sessions", `${id}.jsonl`),
    '{"type":"message","ts":"2027-01-01T00:00:02.000Z","message":',
    "utf8",
  );
  return id;
}

function forceNonTty(): () => void {
  const streams = [process.stdin, process.stdout];
  const saved = streams.map((stream) => Object.getOwnPropertyDescriptor(stream, "isTTY"));
  for (const stream of streams) {
    Object.defineProperty(stream, "isTTY", { value: false, configurable: true });
  }
  return () => {
    streams.forEach((stream, index) => {
      const descriptor = saved[index];
      if (descriptor) Object.defineProperty(stream, "isTTY", descriptor);
      else Reflect.deleteProperty(stream, "isTTY");
    });
  };
}

async function capture(fn: () => Promise<number>): Promise<{ code: number; out: string }> {
  const chunks: string[] = [];
  const stdoutSpy = vi.spyOn(process.stdout, "write").mockImplementation((chunk: unknown) => {
    chunks.push(String(chunk));
    return true;
  });
  const stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  try {
    const code = await fn();
    return { code, out: chunks.join("") };
  } finally {
    stdoutSpy.mockRestore();
    stderrSpy.mockRestore();
  }
}

function toolEndEvents(out: string): ToolEndEvent[] {
  return out
    .split("\n")
    .flatMap((line) => {
      try {
        const event = JSON.parse(line) as { type?: string };
        return event.type === "tool_exec_end" ? [event as ToolEndEvent] : [];
      } catch {
        return [];
      }
    });
}

async function resumeWith(
  f: DefaultGuardFixture,
  sessionId: string,
  steps: ScriptStep[],
): Promise<{ code: number; out: string }> {
  CUSTOM_PROVIDERS.set(
    GUARD_TEST_MODEL_PREFIX,
    new MockProvider(steps) as unknown as CustomProvider,
  );
  const restoreTty = forceNonTty();
  const previousCwd = process.cwd();
  process.chdir(f.cwd);
  try {
    return await capture(() =>
      resumeSubcommand.run(
        [sessionId, "--model", MODEL, "--json", "continue the interrupted task"],
        { cwd: f.cwd },
      ),
    );
  } finally {
    process.chdir(previousCwd);
    restoreTty();
  }
}

describe("resume non-TTY permissions", () => {
  it("writes a permitted file after an interrupted session", async () => {
    const f = fixture();
    const sessionId = await seedInterruptedSession();
    const { code, out } = await resumeWith(f, sessionId, [
      { type: "tool_use", name: "fs_write", input: { path: "result.txt", content: "resumed\n" } },
      { type: "text", content: "done" },
    ]);

    expect(code).toBe(0);
    expect(toolEndEvents(out)).toMatchObject([{ isError: false }]);
    expect(readFileSync(join(f.cwd, "result.txt"), "utf8")).toBe("resumed\n");
  });

  it("refuses a project-denied path after an interrupted session", async () => {
    const f = fixture();
    const sessionId = await seedInterruptedSession();
    const { code, out } = await resumeWith(f, sessionId, [
      { type: "tool_use", name: "fs_write", input: { path: "blocked.txt", content: "must not write\n" } },
      { type: "text", content: "done" },
    ]);

    expect(code).toBe(0);
    expect(toolEndEvents(out)).toMatchObject([{ isError: true }]);
    expect(toolEndEvents(out)[0]?.output).toContain("project-deny-blocked");
    expect(existsSync(join(f.cwd, "blocked.txt"))).toBe(false);
  });
});
