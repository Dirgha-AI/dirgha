import { afterEach, describe, expect, it, vi } from "vitest";
import { runVoice } from "../voice.js";
import type { AppServerClient, NotificationListener } from "../../app-server-client.js";

class FakeClient implements AppServerClient {
  requests: Array<{ method: string; params: Record<string, unknown> }> = [];
  closed = false;
  private listeners = new Set<NotificationListener>();

  constructor(
    private responses: Record<string, Record<string, unknown> | Error>,
  ) {}

  async request(
    method: string,
    params: Record<string, unknown> = {},
  ): Promise<Record<string, unknown>> {
    this.requests.push({ method, params });
    const response = this.responses[method];
    if (response instanceof Error) throw response;
    return response ?? {};
  }

  onNotification(listener: NotificationListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  close(): void {
    this.closed = true;
  }
}

function captureStdout(): { out: string[]; restore(): void } {
  const out: string[] = [];
  const spy = vi
    .spyOn(process.stdout, "write")
    .mockImplementation((chunk: unknown) => {
      out.push(String(chunk));
      return true;
    });
  return { out, restore: () => spy.mockRestore() };
}

afterEach(() => {
  delete process.env["SAVVY_VOICE_LOCAL"];
  vi.restoreAllMocks();
});

describe("voice subcommand Savvy path", () => {
  it("starts and stops a voice session through the app-server client", async () => {
    const client = new FakeClient({
      "savvy/voice/start": {
        sessionId: "vs-1",
        transport: "local-ws",
        sampleRate: 16000,
      },
      "savvy/voice/stop": { text: "hello", seconds: 2 },
    });
    const capture = captureStdout();
    try {
      const code = await runVoice(
        ["--mode=hold", "--provider=fake", "--language=en-IN", "--json", "--local"],
        { cwd: process.cwd() },
        { createClient: () => client },
      );
      expect(code).toBe(0);
    } finally {
      capture.restore();
    }
    expect(client.requests).toEqual([
      {
        method: "savvy/voice/start",
        params: { mode: "hold", provider: "fake", language: "en-IN" },
      },
      { method: "savvy/voice/stop", params: { sessionId: "vs-1" } },
    ]);
    expect(JSON.parse(capture.out.join(""))).toEqual({
      ok: true,
      provider: "fake",
      transport: "local-ws",
      text: "hello",
      evidence: {},
    });
    expect(process.env["SAVVY_VOICE_LOCAL"]).toBe("1");
    expect(client.closed).toBe(true);
  });

  it("prints a JSON error envelope when the app-server reports one", async () => {
    const client = new FakeClient({
      "savvy/voice/start": new Error(
        "app-server error -32050: savvy runtime is not installed; install it with `pip install savvy`",
      ),
    });
    const capture = captureStdout();
    try {
      const code = await runVoice(
        ["--mode=toggle", "--json"],
        { cwd: process.cwd() },
        { createClient: () => client },
      );
      expect(code).toBe(1);
    } finally {
      capture.restore();
    }
    const envelope = JSON.parse(capture.out.join(""));
    expect(envelope.ok).toBe(false);
    expect(envelope.transport).toBe("unavailable");
    expect(envelope.reason).toContain("pip install savvy");
    expect(client.closed).toBe(true);
  });

  it("rejects an invalid --mode before touching the client", async () => {
    const client = new FakeClient({});
    const code = await runVoice(
      ["--mode=shout"],
      { cwd: process.cwd() },
      { createClient: () => client },
    );
    expect(code).toBe(2);
    expect(client.requests).toEqual([]);
  });
});
