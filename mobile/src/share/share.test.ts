import { describe, expect, it } from "vitest";
import {
  createCapacitorShareAdapter,
  createUnavailableShareAdapter,
  createWebShareAdapter,
  loadShareAdapter,
  SHARE_MAX_TEXT_BYTES,
  ShareValidationError,
  validateSharePayload,
  type CapacitorSharePluginLike,
  type NavigatorShareLike,
  type SharePayload,
} from "./share";

const MB = 1024 * 1024;

describe("validateSharePayload", () => {
  it("rejects an empty payload", () => {
    const result = validateSharePayload({});
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe("empty");
  });

  it("accepts text, an https URL and a 20 MiB file", () => {
    const result = validateSharePayload({
      title: "Run report",
      text: "see attached",
      url: "https://dirgha.ai/app",
      files: [{ name: "report.pdf", type: "application/pdf", size: 20 * MB }],
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.payload.totalBytes).toBe(20 * MB);
      expect(result.payload.url).toBe("https://dirgha.ai/app");
    }
  });

  it("rejects non-http URLs", () => {
    for (const url of ["javascript:alert(1)", "data:text/html,x", "file:///etc/passwd"]) {
      const result = validateSharePayload({ url });
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.code).toBe("invalid-url");
    }
  });

  it("rejects malformed URLs", () => {
    const result = validateSharePayload({ url: "not a url" });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe("invalid-url");
  });

  it("rejects oversized text and oversized files", () => {
    const text = validateSharePayload({ text: "x".repeat(SHARE_MAX_TEXT_BYTES + 1) });
    expect(text.ok).toBe(false);
    if (!text.ok) expect(text.code).toBe("text-too-large");

    const file = validateSharePayload({
      files: [{ name: "big.pdf", type: "application/pdf", size: 20 * MB + 1 }],
    });
    expect(file.ok).toBe(false);
    if (!file.ok) expect(file.code).toBe("file-too-large");
  });

  it("rejects a total attachment size over the cap", () => {
    const result = validateSharePayload({
      files: [
        { name: "a.pdf", type: "application/pdf", size: 12 * MB },
        { name: "b.pdf", type: "application/pdf", size: 12 * MB },
      ],
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe("file-too-large");
  });

  it("rejects unsupported file types", () => {
    const result = validateSharePayload({
      files: [{ name: "x.exe", type: "application/x-msdownload", size: 10 }],
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe("unsupported-file");
  });

  it("normalises text and strips NUL", () => {
    const result = validateSharePayload({ text: "a\u0000b\r\nc" });
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.payload.text).toBe("ab\nc");
  });
});

describe("web share adapter", () => {
  it("is unavailable without navigator.share", async () => {
    const adapter = createWebShareAdapter({ navigator: {} });
    expect(adapter.available).toBe(false);
    expect(await adapter.share({ text: "hi" })).toBe("unavailable");
  });

  it("shares text and URLs through navigator.share", async () => {
    const calls: unknown[] = [];
    const navigator: NavigatorShareLike = {
      async share(data) {
        calls.push(data);
      },
    };
    const adapter = createWebShareAdapter({ navigator });
    expect(adapter.available).toBe(true);
    expect(await adapter.share({ text: "hello", url: "https://dirgha.ai" })).toBe(
      "shared",
    );
    expect(calls).toEqual([{ text: "hello", url: "https://dirgha.ai" }]);
  });

  it("maps a dismissed sheet (AbortError) to cancelled", async () => {
    const navigator: NavigatorShareLike = {
      async share() {
        const error = new Error("dismissed");
        error.name = "AbortError";
        throw error;
      },
    };
    const adapter = createWebShareAdapter({ navigator });
    expect(await adapter.share({ text: "hello" })).toBe("cancelled");
  });

  it("refuses files without a File converter", async () => {
    const navigator: NavigatorShareLike = {
      async share() {},
    };
    const adapter = createWebShareAdapter({ navigator });
    const payload: SharePayload = {
      files: [{ name: "a.pdf", type: "application/pdf", size: 10 }],
    };
    expect(adapter.canShare(payload)).toBe(false);
    expect(await adapter.share(payload)).toBe("unavailable");
  });

  it("shares files when canShare and a converter agree", async () => {
    const shared: unknown[] = [];
    const file = { name: "a.pdf" };
    const navigator: NavigatorShareLike = {
      canShare: () => true,
      async share(data) {
        shared.push(data);
      },
    };
    const adapter = createWebShareAdapter({ navigator, toFile: () => file });
    const payload: SharePayload = {
      files: [{ name: "a.pdf", type: "application/pdf", size: 10 }],
    };
    expect(adapter.canShare(payload)).toBe(true);
    expect(await adapter.share(payload)).toBe("shared");
    expect(shared).toEqual([{ files: [file] }]);
  });

  it("throws a typed validation error for bad payloads", async () => {
    const adapter = createWebShareAdapter({ navigator: { async share() {} } });
    await expect(adapter.share({ url: "javascript:alert(1)" })).rejects.toBeInstanceOf(
      ShareValidationError,
    );
  });
});

describe("capacitor share adapter", () => {
  function plugin(overrides: Partial<CapacitorSharePluginLike> = {}): CapacitorSharePluginLike {
    return {
      async share() {
        return {};
      },
      ...overrides,
    };
  }

  it("maps files to content URIs and passes text and URL", async () => {
    const calls: Array<Record<string, unknown>> = [];
    const adapter = createCapacitorShareAdapter(
      plugin({
        async share(options) {
          calls.push({ ...options });
          return {};
        },
      }),
    );
    const outcome = await adapter.share({
      title: "Report",
      text: "attached",
      url: "https://dirgha.ai",
      files: [
        { name: "a.pdf", type: "application/pdf", size: 10, uri: "content://a" },
      ],
    });
    expect(outcome).toBe("shared");
    expect(calls[0]).toMatchObject({
      title: "Report",
      text: "attached",
      url: "https://dirgha.ai",
      files: ["content://a"],
    });
  });

  it("maps a cancel error to cancelled", async () => {
    const adapter = createCapacitorShareAdapter(
      plugin({
        async share() {
          throw new Error("Share cancelled");
        },
      }),
    );
    expect(await adapter.share({ text: "x" })).toBe("cancelled");
  });

  it("cannot share a file without a URI", () => {
    const adapter = createCapacitorShareAdapter(plugin());
    expect(
      adapter.canShare({
        files: [{ name: "a.pdf", type: "application/pdf", size: 10 }],
      }),
    ).toBe(false);
  });
});

describe("loadShareAdapter", () => {
  it("prefers the native plugin", async () => {
    const adapter = await loadShareAdapter({
      loadNative: async () => ({
        async share() {
          return {};
        },
      }),
    });
    expect(adapter.available).toBe(true);
    expect(adapter.canShare({ text: "x" })).toBe(true);
  });

  it("falls back to Web Share", async () => {
    const adapter = await loadShareAdapter({
      loadNative: async () => null,
      navigator: { async share() {} },
    });
    expect(adapter.available).toBe(true);
  });

  it("ends at an honest unavailable adapter", async () => {
    const adapter = await loadShareAdapter({
      loadNative: async () => null,
      navigator: {},
    });
    expect(adapter.available).toBe(false);
    expect(adapter.reason).toBeTruthy();
    expect(adapter.canShare({ text: "x" })).toBe(false);
    expect(await adapter.share({ text: "x" })).toBe("unavailable");
    const direct = createUnavailableShareAdapter("nothing here");
    expect(direct.reason).toBe("nothing here");
  });

  it("survives a native loader that throws", async () => {
    const adapter = await loadShareAdapter({
      loadNative: async () => {
        throw new Error("nope");
      },
      navigator: {},
    });
    expect(adapter.available).toBe(false);
  });
});
