import { describe, expect, it } from "vitest";

import {
  DEEP_LINK_VERSION,
  MAX_DEEP_LINK_FIELD,
  createDeepLinkPayload,
  decodeDeepLinkPayload,
  encodeDeepLinkUri,
  parseDeepLinkUri,
  toNotificationTarget,
  type DeepLinkPayload,
} from "./deepLink";

const APPROVAL_TARGET = {
  threadId: "thread-a",
  approvalId: "apr-1",
  turnId: "turn-1",
  itemId: "item-1",
  filePath: "src/app.ts",
};

describe("creating deep-link payloads", () => {
  it("returns null when a notification has no destination", () => {
    expect(createDeepLinkPayload(undefined)).toBeNull();
    expect(createDeepLinkPayload(null)).toBeNull();
    expect(createDeepLinkPayload({})).toBeNull();
    expect(createDeepLinkPayload({ threadId: "   ", approvalId: "apr-1" })).toBeNull();
  });

  it("keeps only non-empty, bounded fields and trims whitespace", () => {
    const payload = createDeepLinkPayload({
      threadId: "  thread-a  ",
      approvalId: " apr-1 ",
      turnId: "   ",
      itemId: "item-1",
      filePath: "",
    });
    expect(payload).toEqual({
      version: DEEP_LINK_VERSION,
      threadId: "thread-a",
      approvalId: "apr-1",
      itemId: "item-1",
    });
  });

  it("accepts a file-only destination", () => {
    expect(createDeepLinkPayload({ filePath: "src/app.ts" })).toEqual({
      version: DEEP_LINK_VERSION,
      filePath: "src/app.ts",
    });
  });

  it("drops over-long fields and refuses a payload left with no destination", () => {
    expect(
      createDeepLinkPayload({ threadId: "t".repeat(MAX_DEEP_LINK_FIELD + 1) }),
    ).toBeNull();
    const payload = createDeepLinkPayload({
      threadId: "thread-a",
      approvalId: "a".repeat(MAX_DEEP_LINK_FIELD + 1),
    });
    expect(payload).toEqual({ version: DEEP_LINK_VERSION, threadId: "thread-a" });
  });
});

describe("encoding and parsing dirgha:// URIs", () => {
  it("round-trips a thread target with every field", () => {
    const payload = createDeepLinkPayload(APPROVAL_TARGET)!;
    const uri = encodeDeepLinkUri(payload);
    expect(uri.startsWith("dirgha://thread/thread-a?")).toBe(true);
    expect(uri).toContain("approval=apr-1");
    expect(uri).toContain("turn=turn-1");
    expect(uri).toContain("item=item-1");
    expect(uri).toContain("file=src%2Fapp.ts");
    expect(parseDeepLinkUri(uri)).toEqual({ ok: true, payload });
  });

  it("escapes reserved characters and survives the round trip", () => {
    const payload: DeepLinkPayload = {
      version: DEEP_LINK_VERSION,
      threadId: "thread/with spaces&symbols",
      approvalId: "apr=1?x#y",
      filePath: "docs/my file (final).md",
    };
    const parsed = parseDeepLinkUri(encodeDeepLinkUri(payload));
    expect(parsed).toEqual({ ok: true, payload });
  });

  it("round-trips a file-only target and carries an optional thread", () => {
    const fileOnly: DeepLinkPayload = {
      version: DEEP_LINK_VERSION,
      filePath: "src/app.ts",
    };
    const uri = encodeDeepLinkUri(fileOnly);
    expect(uri).toBe("dirgha://file/src%2Fapp.ts");
    expect(parseDeepLinkUri(uri)).toEqual({ ok: true, payload: fileOnly });

    const withThread: DeepLinkPayload = {
      version: DEEP_LINK_VERSION,
      threadId: "thread-a",
      filePath: "src/app.ts",
    };
    const threaded = parseDeepLinkUri("dirgha://file/src%2Fapp.ts?thread=thread-a");
    expect(threaded).toEqual({ ok: true, payload: withThread });
  });

  it("ignores unknown query keys and tolerates a scheme casing difference", () => {
    const parsed = parseDeepLinkUri(
      "DIRGHA://thread/thread-a?approval=apr-1&utm_source=os&item=item-1",
    );
    expect(parsed).toEqual({
      ok: true,
      payload: {
        version: DEEP_LINK_VERSION,
        threadId: "thread-a",
        approvalId: "apr-1",
        itemId: "item-1",
      },
    });
  });

  it("rejects non-strings, wrong schemes, malformed URIs and missing destinations", () => {
    expect(parseDeepLinkUri(42)).toEqual({ ok: false, reason: "not-a-string" });
    expect(parseDeepLinkUri("https://example.com")).toEqual({
      ok: false,
      reason: "wrong-scheme",
    });
    expect(parseDeepLinkUri("dirgha://thread")).toEqual({
      ok: false,
      reason: "malformed",
    });
    expect(parseDeepLinkUri("dirgha://other/thread-a")).toEqual({
      ok: false,
      reason: "malformed",
    });
    expect(parseDeepLinkUri("dirgha://thread/%E0%A4%A")).toEqual({
      ok: false,
      reason: "malformed",
    });
    expect(parseDeepLinkUri("dirgha://thread/")).toEqual({
      ok: false,
      reason: "missing-destination",
    });
    expect(parseDeepLinkUri("")).toEqual({ ok: false, reason: "malformed" });
  });

  it("rejects over-long fields in a URI", () => {
    const long = "a".repeat(MAX_DEEP_LINK_FIELD + 1);
    expect(parseDeepLinkUri(`dirgha://thread/thread-a?approval=${long}`)).toEqual({
      ok: false,
      reason: "malformed",
    });
  });
});

describe("decoding host-supplied payload objects", () => {
  it("accepts a valid payload with or without an explicit version", () => {
    const payload = createDeepLinkPayload(APPROVAL_TARGET)!;
    expect(decodeDeepLinkPayload(payload)).toEqual({ ok: true, payload });
    const { version: _version, ...unversioned } = payload;
    expect(decodeDeepLinkPayload(unversioned)).toEqual({ ok: true, payload });
  });

  it("rejects wrong versions, non-objects, bad field types and empty payloads", () => {
    expect(decodeDeepLinkPayload({ version: 2, threadId: "thread-a" })).toEqual({
      ok: false,
      reason: "unsupported-version",
    });
    expect(decodeDeepLinkPayload("dirgha://thread/thread-a")).toEqual({
      ok: false,
      reason: "malformed",
    });
    expect(decodeDeepLinkPayload([])).toEqual({ ok: false, reason: "malformed" });
    expect(decodeDeepLinkPayload(null)).toEqual({ ok: false, reason: "malformed" });
    expect(decodeDeepLinkPayload({ version: 1, threadId: 12 })).toEqual({
      ok: false,
      reason: "malformed",
    });
    expect(decodeDeepLinkPayload({ version: 1, threadId: "   " })).toEqual({
      ok: false,
      reason: "malformed",
    });
    expect(decodeDeepLinkPayload({ version: 1 })).toEqual({
      ok: false,
      reason: "missing-destination",
    });
  });
});

describe("converting a payload back to a notification target", () => {
  it("copies only the fields that are present", () => {
    const payload: DeepLinkPayload = {
      version: DEEP_LINK_VERSION,
      threadId: "thread-a",
      approvalId: "apr-1",
    };
    expect(toNotificationTarget(payload)).toEqual({
      threadId: "thread-a",
      approvalId: "apr-1",
    });
    expect(toNotificationTarget(createDeepLinkPayload(APPROVAL_TARGET)!)).toEqual(
      APPROVAL_TARGET,
    );
  });
});
