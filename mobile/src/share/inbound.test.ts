import { describe, expect, it, vi } from "vitest";
import {
  createInboundShareController,
  createManualShareIntentSource,
  createPluginShareIntentSource,
  parseInboundIntent,
  sanitizeSharedText,
  type InboundIntent,
  type ShareIntentPluginLike,
} from "./inbound";

const MB = 1024 * 1024;

describe("parseInboundIntent", () => {
  it("accepts and sanitises text", () => {
    const result = parseInboundIntent({
      action: "android.intent.action.SEND",
      type: "text/plain",
      text: "  hello\u0000 world\r\nnext  ",
    });
    expect(result).toEqual({ ok: true, share: { kind: "text", text: "hello world\nnext" } });
  });

  it("classifies a URL-only text as a URL", () => {
    const result = parseInboundIntent({ text: "https://dirgha.ai/app?x=1" });
    expect(result).toEqual({
      ok: true,
      share: { kind: "url", url: "https://dirgha.ai/app?x=1" },
    });
  });

  it("rejects script and data URLs instead of inserting them", () => {
    for (const text of ["javascript:alert(1)", "data:text/html,<b>x</b>", "file:///etc/passwd"]) {
      const result = parseInboundIntent({ text });
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.code).toBe("invalid-url");
    }
  });

  it("validates the url field", () => {
    expect(parseInboundIntent({ url: "https://dirgha.ai" })).toEqual({
      ok: true,
      share: { kind: "url", url: "https://dirgha.ai" },
    });
    const bad = parseInboundIntent({ url: "ftp://example.com" });
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.code).toBe("invalid-url");
  });

  it("accepts a 20 MiB file and rejects one byte more", () => {
    const ok = parseInboundIntent({
      type: "application/pdf",
      file: { name: "doc.pdf", type: "application/pdf", size: 20 * MB, uri: "content://d" },
    });
    expect(ok.ok).toBe(true);
    if (ok.ok && ok.share.kind === "file") {
      expect(ok.share.file.size).toBe(20 * MB);
      expect(ok.share.file.uri).toBe("content://d");
    }

    const tooLarge = parseInboundIntent({
      type: "application/pdf",
      file: { name: "doc.pdf", type: "application/pdf", size: 20 * MB + 1 },
    });
    expect(tooLarge.ok).toBe(false);
    if (!tooLarge.ok) expect(tooLarge.code).toBe("too-large");
  });

  it("rejects files without a size and unsupported types", () => {
    const noSize = parseInboundIntent({
      file: { name: "doc.pdf", type: "application/pdf" },
    });
    expect(noSize.ok).toBe(false);
    if (!noSize.ok) expect(noSize.code).toBe("invalid-file");

    const exe = parseInboundIntent({
      file: { name: "run.exe", type: "application/x-msdownload", size: 10 },
    });
    expect(exe.ok).toBe(false);
    if (!exe.ok) expect(exe.code).toBe("unsupported-type");
  });

  it("reduces file names to a basename", () => {
    const result = parseInboundIntent({
      file: { name: "../../etc/passwd", type: "text/plain", size: 5 },
    });
    expect(result.ok).toBe(true);
    if (result.ok && result.share.kind === "file") {
      expect(result.share.file.name).toBe("passwd");
    }
  });

  it("rejects a file that does not match the intent mime type", () => {
    const result = parseInboundIntent({
      type: "image/*",
      file: { name: "doc.pdf", type: "application/pdf", size: 10 },
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe("mime-mismatch");
  });

  it("rejects empty content and unknown actions", () => {
    const empty = parseInboundIntent({});
    expect(empty.ok).toBe(false);
    if (!empty.ok) expect(empty.code).toBe("empty");

    const action = parseInboundIntent({
      action: "android.intent.action.CALL",
      text: "hi",
    });
    expect(action.ok).toBe(false);
    if (!action.ok) expect(action.code).toBe("unsupported-action");
  });

  it("rejects text over the configured cap", () => {
    const result = parseInboundIntent({ text: "x".repeat(100) }, { maxTextBytes: 10 });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe("text-too-large");
  });

  it("sanitises control characters but keeps tabs and newlines", () => {
    expect(sanitizeSharedText("a\u0001b\tc\nd\u007f")).toBe("ab\tc\nd");
  });
});

describe("inbound share controller", () => {
  it("drains one pending intent, clears it and handles live intents", async () => {
    const source = createManualShareIntentSource([
      { id: "p1", text: "from cold start" },
    ]);
    const shared: string[] = [];
    const controller = createInboundShareController({
      source,
      onShare: (share) => {
        shared.push(share.kind === "text" ? share.text : share.kind);
      },
    });

    await controller.start();
    expect(source.pendingCount()).toBe(0);
    expect(shared).toEqual(["from cold start"]);

    source.emit({ id: "l1", text: "while running" });
    await vi.waitFor(() => expect(shared).toEqual(["from cold start", "while running"]));
    expect(controller.isRunning()).toBe(true);
  });

  it("dedupes the same intent id delivered twice", async () => {
    const source = createManualShareIntentSource();
    const shared: string[] = [];
    const controller = createInboundShareController({
      source,
      onShare: (share) => {
        shared.push(share.kind === "text" ? share.text : share.kind);
      },
    });
    await controller.start();
    source.emit({ id: "same", text: "once" });
    source.emit({ id: "same", text: "once" });
    await vi.waitFor(() => expect(shared).toEqual(["once"]));
    expect(shared).toHaveLength(1);
  });

  it("reports rejections and keeps handling later intents", async () => {
    const source = createManualShareIntentSource([
      { id: "bad", file: { name: "big.pdf", type: "application/pdf", size: 20 * MB + 1 } },
    ]);
    const rejected: string[] = [];
    const shared: string[] = [];
    const controller = createInboundShareController({
      source,
      onShare: (share) => {
        shared.push(share.kind);
      },
      onReject: (rejection) => rejected.push(rejection.code),
    });
    await controller.start();
    expect(rejected).toEqual(["too-large"]);
    expect(shared).toEqual([]);

    source.emit({ id: "ok", text: "fine" });
    await vi.waitFor(() => expect(shared).toEqual(["text"]));
    expect(rejected).toEqual(["too-large"]);
  });

  it("stops forwarding after stop() and removes the listener", async () => {
    const source = createManualShareIntentSource();
    const shared: string[] = [];
    const controller = createInboundShareController({
      source,
      onShare: (share) => {
        shared.push(share.kind);
      },
    });
    await controller.start();
    controller.stop();
    source.emit({ text: "after stop" });
    await Promise.resolve();
    expect(shared).toEqual([]);
    expect(controller.isRunning()).toBe(false);
  });

  it("handles intents in arrival order", async () => {
    const source = createManualShareIntentSource();
    const order: string[] = [];
    const controller = createInboundShareController({
      source,
      async onShare(share) {
        if (share.kind !== "text") return;
        await new Promise((resolve) => setTimeout(resolve, share.text === "first" ? 5 : 0));
        order.push(share.text);
      },
    });
    await controller.start();
    source.emit({ text: "first" });
    source.emit({ text: "second" });
    await vi.waitFor(() => expect(order).toEqual(["first", "second"]));
  });

  it("clears a pending intent even when it is rejected", async () => {
    const source = createManualShareIntentSource([{ text: "x".repeat(10) }]);
    const controller = createInboundShareController({
      source,
      limits: { maxTextBytes: 5 },
      onShare: () => {},
    });
    await controller.start();
    expect(source.pendingCount()).toBe(0);
  });
});

describe("plugin share intent source", () => {
  it("wraps the native plugin shape and removes the listener", async () => {
    let listener: ((intent: InboundIntent) => void) | null = null;
    let removed = 0;
    const plugin: ShareIntentPluginLike = {
      async getPendingShare() {
        return { id: "pending", text: "pending text" };
      },
      async clearPendingShare() {},
      addListener(_event, callback) {
        listener = callback;
        return {
          remove: () => {
            removed += 1;
          },
        };
      },
    };
    const source = createPluginShareIntentSource(plugin);
    const shared: string[] = [];
    const controller = createInboundShareController({
      source,
      onShare: (share) => {
        shared.push(share.kind === "text" ? share.text : share.kind);
      },
    });
    await controller.start();
    expect(shared).toEqual(["pending text"]);
    (listener as ((intent: InboundIntent) => void) | null)?.({ text: "live" });
    await vi.waitFor(() => expect(shared).toEqual(["pending text", "live"]));
    controller.stop();
    expect(removed).toBe(1);
  });
});
