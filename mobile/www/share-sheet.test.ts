// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import {
  createShareSheet,
  formatShareText,
  prepareSharePayload,
  redactSecrets,
  sanitizeShareUrl,
  type ShareNavigatorLike,
} from "./share-sheet";

const JWT = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.signaturevalue123";
const GITHUB_TOKEN = "ghp_abcdefghijklmnopqrstuvwxyz0123456789";
const OPENAI_LIKE_TOKEN = "sk-proj-abcdefghijklmnopqrstuvwxyz";

describe("redactSecrets", () => {
  it("removes bearer credentials, assignments, token prefixes and JWTs", () => {
    const input = [
      "Authorization: Bearer supersecrettoken123",
      `api_key=abc123secret`,
      `{"token": "json-secret-value"}`,
      `leaked ${GITHUB_TOKEN}`,
      `leaked ${OPENAI_LIKE_TOKEN}`,
      `jwt ${JWT}`,
      "password: hunter2",
      "-----BEGIN PRIVATE KEY-----\nMIIEowIBAAKCAQEA\n-----END PRIVATE KEY-----",
      "https://user:pass@example.com/path",
    ].join("\n");
    const redacted = redactSecrets(input);
    for (const secret of [
      "supersecrettoken123",
      "abc123secret",
      "json-secret-value",
      GITHUB_TOKEN,
      OPENAI_LIKE_TOKEN,
      JWT,
      "hunter2",
      "MIIEowIBAAKCAQEA",
      "user:pass@",
    ]) {
      expect(redacted, secret).not.toContain(secret);
    }
    expect(redacted).toContain("[redacted]");
    expect(redacted).toContain("api_key=[redacted]");
    expect(redacted).toContain("https://[redacted]@example.com/path");
  });

  it("scrubs exact extra secrets", () => {
    const result = redactSecrets("note contains my-very-private-value here", [
      "my-very-private-value",
    ]);
    expect(result).not.toContain("my-very-private-value");
    expect(result).toContain("[redacted]");
  });

  it("leaves ordinary prose intact", () => {
    expect(redactSecrets("Fixed the failing test and updated the README.")).toBe(
      "Fixed the failing test and updated the README.",
    );
  });
});

describe("sanitizeShareUrl", () => {
  it("keeps http(s) URLs and removes credentials, sensitive query params and fragments", () => {
    expect(
      sanitizeShareUrl("https://dirgha.ai/app/session/1?token=abc&api_key=xyz&tab=diff#secret"),
    ).toBe("https://dirgha.ai/app/session/1?tab=diff");
    expect(sanitizeShareUrl("https://user:pass@dirgha.ai/a?code=123")).toBe(
      "https://dirgha.ai/a",
    );
  });

  it("rejects non-http(s), malformed, overlong and secret-bearing URLs", () => {
    expect(sanitizeShareUrl("javascript:alert(1)")).toBeUndefined();
    expect(sanitizeShareUrl("file:///etc/passwd")).toBeUndefined();
    expect(sanitizeShareUrl("not a url")).toBeUndefined();
    expect(sanitizeShareUrl(`https://dirgha.ai/${"a".repeat(2100)}`)).toBeUndefined();
    expect(
      sanitizeShareUrl("https://dirgha.ai/a/super-secret-value", ["super-secret-value"]),
    ).toBeUndefined();
  });
});

describe("prepareSharePayload", () => {
  it("builds a redacted session payload", () => {
    const result = prepareSharePayload({
      kind: "session",
      id: "sess_1",
      title: "Fix auth with sk-proj-secretvalue123",
      summary: `Token ${GITHUB_TOKEN} was used. api_key=abc123secret`,
      url: "https://dirgha.ai/app/session/sess_1?token=leak&view=runs",
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.payload.title).not.toContain("sk-proj-secretvalue123");
    expect(result.payload.text).not.toContain(GITHUB_TOKEN);
    expect(result.payload.text).not.toContain("abc123secret");
    expect(result.payload.url).toBe("https://dirgha.ai/app/session/sess_1?view=runs");
  });

  it("never includes artifact content unless the user chose to include it", () => {
    const artifact = {
      kind: "artifact" as const,
      name: "report.md",
      summary: "Quarterly summary",
      content: "FILE BODY THAT MUST NOT LEAVE THE DEVICE",
      url: "https://dirgha.ai/app/file?workspace=ws",
    };
    const defaultResult = prepareSharePayload(artifact);
    expect(defaultResult.ok).toBe(true);
    if (defaultResult.ok) {
      expect(defaultResult.payload.text).not.toContain("FILE BODY");
      expect(formatShareText(defaultResult.payload)).not.toContain("FILE BODY");
    }

    const withContent = prepareSharePayload(
      { ...artifact, content: "FILE BODY token=topsecret123" },
      { includeContent: true },
    );
    expect(withContent.ok).toBe(true);
    if (withContent.ok) {
      expect(withContent.payload.text).toContain("FILE BODY");
      expect(withContent.payload.text).not.toContain("topsecret123");
    }
  });

  it("passes only options.includeContent === true", () => {
    const source = {
      kind: "artifact" as const,
      name: "a.txt",
      content: "chosen content",
    };
    const truthy = prepareSharePayload(source, { includeContent: "yes" as unknown as boolean });
    expect(truthy.ok).toBe(true);
    if (truthy.ok) expect(truthy.payload.text).not.toContain("chosen content");
  });

  it("rejects invalid URLs, empty sources and oversized text", () => {
    expect(
      prepareSharePayload({ kind: "session", id: "s", url: "javascript:alert(1)" }),
    ).toMatchObject({ ok: false, code: "invalid-url" });
    expect(prepareSharePayload({ kind: "session", id: "" })).toMatchObject({
      ok: false,
      code: "invalid-source",
    });
    expect(
      prepareSharePayload(
        { kind: "artifact", name: "big.txt", content: "x".repeat(70 * 1024) },
        { includeContent: true },
      ),
    ).toMatchObject({ ok: false, code: "text-too-large" });
  });

  it("truncates overly long titles", () => {
    const result = prepareSharePayload({
      kind: "artifact",
      name: "a".repeat(500),
    });
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.payload.title.length).toBeLessThanOrEqual(200);
  });
});

describe("createShareSheet", () => {
  it("uses Web Share when available and does not copy to clipboard", async () => {
    const share = vi.fn(async () => {});
    const writeText = vi.fn(async () => {});
    const navigator: ShareNavigatorLike = { share, clipboard: { writeText } };
    const sheet = createShareSheet({ navigator, clipboard: { writeText } });
    const outcome = await sheet.share({
      kind: "session",
      id: "s1",
      title: "Session",
      summary: "token=abc123secret",
      url: "https://dirgha.ai/app/session/s1?token=xyz",
    });
    expect(outcome.status).toBe("shared");
    expect(writeText).not.toHaveBeenCalled();
    expect(share).toHaveBeenCalledTimes(1);
    const data = (share.mock.calls as unknown as Array<[Record<string, unknown>]>)[0][0];
    expect(data.url).toBe("https://dirgha.ai/app/session/s1");
    expect(data.text).not.toContain("abc123secret");
    expect(data.text).not.toContain("token=xyz");
  });

  it("treats cancelling the share sheet as a no-op", async () => {
    const error = new Error("Share cancelled");
    error.name = "AbortError";
    const share = vi.fn(async () => {
      throw error;
    });
    const writeText = vi.fn(async () => {});
    const sheet = createShareSheet({
      navigator: { share },
      clipboard: { writeText },
    });
    const outcome = await sheet.share({ kind: "session", id: "s1" });
    expect(outcome).toEqual({ status: "cancelled", method: "web-share" });
    expect(writeText).not.toHaveBeenCalled();
  });

  it("falls back to the clipboard when Web Share is unavailable", async () => {
    const writeText = vi.fn(async (_text: string) => {});
    const sheet = createShareSheet({ navigator: {}, clipboard: { writeText } });
    const outcome = await sheet.share({
      kind: "artifact",
      name: "report.md",
      summary: "Summary",
      content: "TOP SECRET CONTENT",
      url: "https://dirgha.ai/a?token=leak",
    });
    expect(outcome.status).toBe("copied");
    expect(writeText).toHaveBeenCalledTimes(1);
    const copied = writeText.mock.calls[0][0];
    expect(copied).toContain("report.md");
    expect(copied).toContain("https://dirgha.ai/a");
    expect(copied).not.toContain("TOP SECRET CONTENT");
    expect(copied).not.toContain("token=leak");
  });

  it("falls back to clipboard when canShare refuses the payload", async () => {
    const share = vi.fn(async () => {});
    const writeText = vi.fn(async () => {});
    const sheet = createShareSheet({
      navigator: { share, canShare: () => false },
      clipboard: { writeText },
    });
    const outcome = await sheet.share({ kind: "session", id: "s1" });
    expect(outcome.status).toBe("copied");
    expect(share).not.toHaveBeenCalled();
    expect(writeText).toHaveBeenCalledTimes(1);
  });

  it("reports unavailable when neither API exists", async () => {
    const sheet = createShareSheet({ navigator: {}, clipboard: null });
    const outcome = await sheet.share({ kind: "session", id: "s1" });
    expect(outcome.status).toBe("unavailable");
  });

  it("does not silently fall back when Web Share fails for another reason", async () => {
    const share = vi.fn(async () => {
      throw new Error("platform failure");
    });
    const writeText = vi.fn(async () => {});
    const sheet = createShareSheet({
      navigator: { share },
      clipboard: { writeText },
    });
    const outcome = await sheet.share({ kind: "session", id: "s1" });
    expect(outcome).toMatchObject({ status: "failed", code: "share-failed" });
    expect(writeText).not.toHaveBeenCalled();
  });

  it("reports clipboard failures honestly", async () => {
    const writeText = vi.fn(async () => {
      throw new Error("denied");
    });
    const sheet = createShareSheet({ navigator: {}, clipboard: { writeText } });
    const outcome = await sheet.share({ kind: "session", id: "s1" });
    expect(outcome).toMatchObject({ status: "failed", code: "clipboard-failed" });
  });

  it("returns validation failures without invoking either API", async () => {
    const share = vi.fn(async () => {});
    const writeText = vi.fn(async () => {});
    const sheet = createShareSheet({
      navigator: { share },
      clipboard: { writeText },
    });
    const outcome = await sheet.share({
      kind: "session",
      id: "s1",
      url: "http://user:pass@example.com/?token=secret",
    });
    // Credentials and token params are stripped, so this one is shared safely.
    expect(outcome.status).toBe("shared");

    const bad = await sheet.share({ kind: "session", id: "s1", url: "data:text/html,x" });
    expect(bad).toMatchObject({ status: "failed", code: "invalid-url" });
    expect(share).toHaveBeenCalledTimes(1);
    expect(writeText).not.toHaveBeenCalled();
  });
});
