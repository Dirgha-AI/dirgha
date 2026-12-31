import { afterEach, describe, expect, it, vi } from "vitest";
import {
  exitCodeForError,
  redactCliSecrets,
  reportFatalError,
  wantsJsonOutput,
} from "../error-boundary.js";

function capture() {
  const out: string[] = [];
  const err: string[] = [];
  const outSpy = vi
    .spyOn(process.stdout, "write")
    .mockImplementation((chunk: string | Uint8Array) => {
      out.push(String(chunk));
      return true;
    });
  const errSpy = vi
    .spyOn(process.stderr, "write")
    .mockImplementation((chunk: string | Uint8Array) => {
      err.push(String(chunk));
      return true;
    });
  return {
    out: () => out.join(""),
    err: () => err.join(""),
    restore: () => {
      outSpy.mockRestore();
      errSpy.mockRestore();
    },
  };
}

let restore: (() => void) | null = null;
afterEach(() => {
  restore?.();
  restore = null;
});

describe("CLI fatal error boundary", () => {
  it("writes diagnostics to stderr, leaves stdout clean, and exits 2", async () => {
    const cap = capture();
    restore = cap.restore;
    const code = await reportFatalError(new Error("network unreachable"), { json: false });
    expect(code).toBe(2);
    expect(cap.out()).toBe("");
    expect(cap.err()).toContain("Fatal: network unreachable");
  });

  it("emits exactly one JSON error envelope on stderr under --json", async () => {
    const cap = capture();
    restore = cap.restore;
    const code = await reportFatalError(new Error("boom"), { json: true });
    expect(code).toBe(2);
    expect(cap.out()).toBe("");
    const lines = cap.err().split("\n").filter((l) => l.trim() !== "");
    expect(lines).toHaveLength(1);
    const parsed = JSON.parse(lines[0]) as {
      ok: boolean;
      error: { code: string; message: string };
    };
    expect(parsed.ok).toBe(false);
    expect(parsed.error.code).toBe("INTERNAL");
    expect(parsed.error.message).toBe("boom");
  });

  it("preserves an error's own exit status and scoped JSON code", async () => {
    const cap = capture();
    restore = cap.restore;
    const err = Object.assign(new Error("job refused"), { exitCode: 3, code: "CONFLICT" });
    expect(await reportFatalError(err, { json: true })).toBe(3);
    const parsed = JSON.parse(cap.err().trim()) as { error: { code: string } };
    expect(parsed.error.code).toBe("CONFLICT");
    expect(exitCodeForError(Object.assign(new Error("x"), { exitCode: 200 }))).toBe(2);
  });

  it("never echoes credentials in human or JSON output", async () => {
    const markers = [
      "dummy_authorization_marker_1234",
      "dummy_query_marker_1234",
      "dummy_key_marker_1234",
      "dummy_sk_marker_1234567890",
    ];
    const message =
      `upstream failed: Authorization: Bearer ${markers[0]} ` +
      `https://models.example.test/v1?key=${markers[1]} ` +
      `api_key=${markers[2]} sk-${markers[3]}`;
    const cap = capture();
    restore = cap.restore;
    await reportFatalError(new Error(message), { json: false });
    await reportFatalError(new Error(message), { json: true });
    const output = cap.out() + cap.err();
    for (const marker of markers) {
      expect(output).not.toContain(marker);
    }
    expect(output).toContain("[REDACTED]");
  });

  it("redacts JWT-shaped tokens and leaves ordinary text alone", () => {
    const jwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJkdW1teSJ9.c2lnbmF0dXJl";
    const redacted = redactCliSecrets(`token ${jwt} failed`);
    expect(redacted).not.toContain(jwt);
    expect(redacted).toContain("failed");
    expect(redactCliSecrets("DEEPSEEK_API_KEY is required")).toBe(
      "DEEPSEEK_API_KEY is required",
    );
  });

  it("detects --json in the raw argv", () => {
    expect(wantsJsonOutput(["status", "--json"])).toBe(true);
    expect(wantsJsonOutput(["status"])).toBe(false);
  });
});
