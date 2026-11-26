import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import { runCrashReport } from "../crash-report.js";

function writeConfig(endpoint: string): void {
  const dir = join(homedir(), ".dirgha");
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "config.json"),
    JSON.stringify({ telemetry: { enabled: true, endpoint } }),
    "utf8"
  );
}

function sendRecords(): any[] {
  const path = join(homedir(), ".dirgha", "audit", "crash-sends.jsonl");
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

const FAKE_KEY = ["sk-live-", "0123456789abcdef"].join("");

describe("crash report", () => {
  let out: string;
  let writeSpy: ReturnType<typeof vi.spyOn>;
  const endpoint = "https://collector.example.test/crash";
  const savedFetch = globalThis.fetch;
  const savedPrivate = process.env.DIRGHA_ALLOW_PRIVATE_FETCH;

  beforeEach(() => {
    out = "";
    writeSpy = vi
      .spyOn(process.stdout, "write")
      .mockImplementation((chunk: any) => {
        out += String(chunk);
        return true;
      });
    writeConfig(endpoint);
    process.env.DIRGHA_ALLOW_PRIVATE_FETCH = "1";
  });

  afterEach(() => {
    writeSpy.mockRestore();
    globalThis.fetch = savedFetch;
    if (savedPrivate === undefined) delete process.env.DIRGHA_ALLOW_PRIVATE_FETCH;
    else process.env.DIRGHA_ALLOW_PRIVATE_FETCH = savedPrivate;
    rmSync(join(homedir(), ".dirgha"), { recursive: true, force: true });
  });

  it("previews the bundle and cancels when stdin is not a TTY", async () => {
    const code = await runCrashReport({ argv: [] });

    expect(code).toBe(0);
    expect(out).toContain("Crash report bundle preview:");
    expect(out).toContain("non-TTY: cancelling");
    expect(out).toContain(endpoint);
    expect(sendRecords()).toEqual([]);
  });

  it("sends with --yes in a non-TTY and records the send", async () => {
    const fetchMock = vi.fn(async () => new Response("ok", { status: 200 }));
    globalThis.fetch = fetchMock as any;

    const code = await runCrashReport({ argv: ["--yes"] });

    expect(code).toBe(0);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as any;
    expect(url).toBe(endpoint);
    expect(init.method).toBe("POST");
    expect(init.redirect).toBe("manual");
    const body = JSON.parse(init.body);
    expect(body.version).toMatch(/^\d+\.\d+\.\d+/);
    const expectedOs = process.platform === "win32" ? "win" : process.platform === "darwin" ? "macos" : process.platform;
    expect(body.os).toBe(expectedOs);
    expect(body.node).toMatch(/^v\d+$/);

    const records = sendRecords();
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({ endpoint, ok: true });
    expect(records[0].preview_sha256).toMatch(/^[0-9a-f]{16}$/);
    expect(records[0].bytes_sent).toBeGreaterThan(0);
    expect(out).toContain("sent");
  });

  it("returns 1 and records the failure when the send fails", async () => {
    globalThis.fetch = vi.fn(async () => {
      throw new Error("network down");
    }) as any;

    const code = await runCrashReport({ argv: ["-y"] });

    expect(code).toBe(1);
    expect(sendRecords()).toHaveLength(1);
    expect(sendRecords()[0].ok).toBe(false);
    expect(out).toContain("send failed");
  });

  it("refuses endpoints the SSRF guard rejects", async () => {
    delete process.env.DIRGHA_ALLOW_PRIVATE_FETCH;
    writeConfig("http://169.254.169.254/latest");
    const fetchMock = vi.fn(async () => new Response("ok"));
    globalThis.fetch = fetchMock as any;

    const code = await runCrashReport({ argv: ["--yes"] });

    expect(code).toBe(1);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(sendRecords()[0].ok).toBe(false);
  });

  it("redacts last-error messages and audit paths in the bundle", async () => {
    const fetchMock = vi.fn(async () => new Response("ok", { status: 200 }));
    globalThis.fetch = fetchMock as any;

    const home = homedir();
    mkdirSync(join(home, ".dirgha", "audit"), { recursive: true });
    writeFileSync(
      join(home, ".dirgha", "last-error.json"),
      JSON.stringify({
        name: "TypeError",
        message: `failed reading "${home}/secret/project" with ${FAKE_KEY}`,
        stack: [`at run (${home}/src/a.ts:1:1)`, "", "x"],
      }),
      "utf8"
    );
    writeFileSync(
      join(home, ".dirgha", "audit", "session.jsonl"),
      Array.from({ length: 7 }, (_, i) =>
        JSON.stringify({
          ts: `2024-01-0${i + 1}`,
          event: "tool",
          detail: `read ${home}/file${i}.ts`,
        })
      ).join("\n"),
      "utf8"
    );

    await runCrashReport({ argv: ["--yes"] });
    const body = JSON.parse((fetchMock.mock.calls[0] as any)[1].body);

    expect(body.last_error.name).toBe("TypeError");
    expect(body.last_error.message_redacted).toContain('"[REDACTED]"');
    expect(body.last_error.message_redacted).toContain("[REDACTED]");
    expect(body.last_error.message_redacted).not.toContain(FAKE_KEY);
    expect(body.last_error.message_redacted).not.toContain(home);
    expect(body.last_error.stack[0]).toContain("~");
    expect(body.last_error.stack).toHaveLength(3);

    expect(body.audit_tail).toHaveLength(5);
    expect(body.audit_tail[0].ts).toBe("2024-01-03");
    expect(body.audit_tail[0].detail).toContain("~");
    expect(body.audit_tail[0].detail).not.toContain(home);
  });

  it("reports only the names of credential-shaped env vars", async () => {
    const fetchMock = vi.fn(async () => new Response("ok", { status: 200 }));
    globalThis.fetch = fetchMock as any;
    process.env.DIRGHA_TEST_API_KEY = ["su", "per-secret-value"].join("");
    process.env.DIRGHA_HOME = "/tmp/whatever";
    process.env.OPENAI_API_KEY = FAKE_KEY;

    try {
      await runCrashReport({ argv: ["--yes"] });
      const raw = (fetchMock.mock.calls[0] as any)[1].body as string;
      const body = JSON.parse(raw);

      expect(body.env_var_names).toContain("DIRGHA_TEST_API_KEY");
      expect(body.env_var_names).toContain("OPENAI_API_KEY");
      expect(body.env_var_names).not.toContain("DIRGHA_HOME");
      expect(raw).not.toContain("per-secret-value");
      expect(raw).not.toContain(FAKE_KEY);
    } finally {
      delete process.env.DIRGHA_TEST_API_KEY;
      delete process.env.DIRGHA_HOME;
      delete process.env.OPENAI_API_KEY;
    }
  });

  it("tolerates a corrupt last-error file and an empty audit log", async () => {
    const fetchMock = vi.fn(async () => new Response("ok", { status: 200 }));
    globalThis.fetch = fetchMock as any;
    const dir = join(homedir(), ".dirgha");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "last-error.json"), "{not json", "utf8");

    const code = await runCrashReport({ argv: ["--yes"] });
    const body = JSON.parse((fetchMock.mock.calls[0] as any)[1].body);

    expect(code).toBe(0);
    expect(body.last_error).toBeUndefined();
    expect(body.audit_tail).toEqual([]);
    expect(out).toContain("Last error: (none recorded");
  });

  it("marks unparseable audit lines instead of dropping the file", async () => {
    const fetchMock = vi.fn(async () => new Response("ok", { status: 200 }));
    globalThis.fetch = fetchMock as any;
    const dir = join(homedir(), ".dirgha", "audit");
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, "s.jsonl"),
      `${JSON.stringify({ timestamp: "t1", kind: "user" })}\nnot-json\n`,
      "utf8"
    );

    await runCrashReport({ argv: ["--yes"] });
    const body = JSON.parse((fetchMock.mock.calls[0] as any)[1].body);

    expect(body.audit_tail).toEqual([
      { ts: "t1", event: "user", detail: "" },
      { ts: "", event: "unparseable", detail: "" },
    ]);
  });
});
