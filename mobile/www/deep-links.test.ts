// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import {
  createDeepLinkRouter,
  parseDeepLink,
  renderUnrecognizedLink,
  type DeepLink,
} from "./deep-links";

describe("parseDeepLink", () => {
  it("parses a session link", () => {
    const result = parseDeepLink("dirgha://session/sess_123");
    expect(result).toEqual({ ok: true, link: { kind: "session", sessionId: "sess_123" } });
  });

  it("parses scheme and host case-insensitively and decodes file paths", () => {
    const result = parseDeepLink("DIRGHA://FILE/docs/my%20file.md?workspace=ws-1");
    expect(result).toEqual({
      ok: true,
      link: { kind: "file", path: "docs/my file.md", workspaceId: "ws-1" },
    });
  });

  it("rejects non-strings, empty, whitespace-padded and overlong links", () => {
    expect(parseDeepLink(null)).toMatchObject({ ok: false, code: "malformed" });
    expect(parseDeepLink(42)).toMatchObject({ ok: false, code: "malformed" });
    expect(parseDeepLink("")).toMatchObject({ ok: false, code: "empty" });
    expect(parseDeepLink(" dirgha://session/a")).toMatchObject({ ok: false, code: "malformed" });
    expect(parseDeepLink("dirgha://session/a\n")).toMatchObject({ ok: false, code: "malformed" });
    expect(parseDeepLink(`dirgha://session/${"a".repeat(3000)}`)).toMatchObject({
      ok: false,
      code: "too-long",
    });
  });

  it("rejects unknown schemes, credential URLs, ports, fragments and unknown hosts", () => {
    for (const raw of [
      "https://dirgha.ai/session/a",
      "javascript:alert(1)",
      "file:///etc/passwd",
      "other://session/a",
    ]) {
      expect(parseDeepLink(raw)).toMatchObject({ ok: false, code: "unknown-scheme" });
    }
    expect(parseDeepLink("dirgha:/session/a")).toMatchObject({ ok: false, code: "malformed" });
    expect(parseDeepLink("not a link")).toMatchObject({ ok: false, code: "malformed" });
    expect(parseDeepLink("dirgha://user:pass@session/a")).toMatchObject({
      ok: false,
      code: "malformed",
    });
    expect(parseDeepLink("dirgha://session:443/a")).toMatchObject({ ok: false, code: "malformed" });
    expect(parseDeepLink("dirgha://session/a#frag")).toMatchObject({ ok: false, code: "malformed" });
    expect(parseDeepLink("dirgha://settings/a")).toMatchObject({
      ok: false,
      code: "unsupported-host",
    });
  });

  it("validates session ids and rejects query parameters", () => {
    expect(parseDeepLink("dirgha://session/bad%20id")).toMatchObject({
      ok: false,
      code: "invalid-session-id",
    });
    expect(parseDeepLink("dirgha://session/")).toMatchObject({
      ok: false,
      code: "invalid-session-id",
    });
    expect(parseDeepLink("dirgha://session/a/b")).toMatchObject({
      ok: false,
      code: "invalid-session-id",
    });
    expect(parseDeepLink("dirgha://session/a?workspace=w")).toMatchObject({
      ok: false,
      code: "unknown-param",
    });
  });

  it("requires exactly one valid workspace on file links", () => {
    expect(parseDeepLink("dirgha://file/a.md")).toMatchObject({
      ok: false,
      code: "missing-workspace",
    });
    expect(parseDeepLink("dirgha://file/a.md?workspace=")).toMatchObject({
      ok: false,
      code: "missing-workspace",
    });
    expect(parseDeepLink("dirgha://file/a.md?workspace=a&workspace=b")).toMatchObject({
      ok: false,
      code: "invalid-workspace",
    });
    expect(parseDeepLink("dirgha://file/a.md?workspace=../ws")).toMatchObject({
      ok: false,
      code: "invalid-workspace",
    });
    expect(parseDeepLink("dirgha://file/a.md?workspace=ws&extra=1")).toMatchObject({
      ok: false,
      code: "unknown-param",
    });
  });

  it("rejects path traversal, encoded traversal and backslashes", () => {
    for (const raw of [
      "dirgha://file/../etc/passwd?workspace=ws",
      "dirgha://file/a/../../etc/passwd?workspace=ws",
      "dirgha://file/./a.md?workspace=ws",
      "dirgha://file/%2e%2e/etc/passwd?workspace=ws",
      "dirgha://file/%252e%252e/etc/passwd?workspace=ws",
      "dirgha://file/a%2Fb.md?workspace=ws",
      "dirgha://file/a%5Cb.md?workspace=ws",
      "dirgha://file/dir%5Cfile.md?workspace=ws",
      "dirgha://session/..",
    ]) {
      const result = parseDeepLink(raw);
      expect(result.ok, raw).toBe(false);
      if (!result.ok) expect(result.code, raw).toBe("traversal");
    }
  });

  it("rejects malformed file paths", () => {
    expect(parseDeepLink("dirgha://file/?workspace=ws")).toMatchObject({
      ok: false,
      code: "invalid-path",
    });
    expect(parseDeepLink("dirgha://file/a//b.md?workspace=ws")).toMatchObject({
      ok: false,
      code: "invalid-path",
    });
    expect(parseDeepLink("dirgha://file/a/%E0%A4%A.md?workspace=ws")).toMatchObject({
      ok: false,
      code: "invalid-path",
    });
    expect(parseDeepLink(`dirgha://file/${"a".repeat(600)}.md?workspace=ws`)).toMatchObject({
      ok: false,
      code: "too-long",
    });
  });
});

describe("createDeepLinkRouter", () => {
  it("defers a cold-start link until ready and navigates it once", () => {
    const navigated: DeepLink[] = [];
    const router = createDeepLinkRouter({ navigate: (link) => navigated.push(link) });
    expect(router.ready).toBe(false);

    expect(router.handleLink("dirgha://session/cold")).toMatchObject({ status: "deferred" });
    expect(router.handleLink("dirgha://session/cold")).toMatchObject({ status: "duplicate" });
    expect(navigated).toEqual([]);

    expect(router.markReady()).toMatchObject({ status: "navigated" });
    expect(navigated).toEqual([{ kind: "session", sessionId: "cold" }]);
    expect(router.markReady()).toBeNull();
    expect(router.handleLink("dirgha://session/cold")).toMatchObject({ status: "duplicate" });
    expect(navigated).toHaveLength(1);
  });

  it("replaces an earlier pending cold link with a newer one", () => {
    const navigated: DeepLink[] = [];
    const router = createDeepLinkRouter({ navigate: (link) => navigated.push(link) });
    expect(router.handleLink("dirgha://session/one")).toMatchObject({ status: "deferred" });
    expect(router.handleLink("dirgha://session/two")).toMatchObject({ status: "deferred" });
    router.markReady();
    expect(navigated).toEqual([{ kind: "session", sessionId: "two" }]);
  });

  it("navigates warm resume links immediately and dedupes repeated deliveries", () => {
    const navigated: DeepLink[] = [];
    const router = createDeepLinkRouter({ navigate: (link) => navigated.push(link) });
    router.markReady();

    expect(router.handleLink("dirgha://file/docs/a.md?workspace=ws")).toMatchObject({
      status: "navigated",
    });
    expect(router.handleLink("dirgha://file/docs/%61.md?workspace=ws")).toMatchObject({
      status: "duplicate",
    });
    expect(navigated).toEqual([
      { kind: "file", path: "docs/a.md", workspaceId: "ws" },
    ]);

    // Same path in a different workspace is a distinct target.
    expect(router.handleLink("dirgha://file/docs/a.md?workspace=other")).toMatchObject({
      status: "navigated",
    });
    expect(navigated).toHaveLength(2);
  });

  it("forgets duplicates after the dedupe window and caps remembered links", () => {
    let now = 1_000;
    const navigated: DeepLink[] = [];
    const router = createDeepLinkRouter({
      navigate: (link) => navigated.push(link),
      now: () => now,
      dedupeWindowMs: 100,
      maxRemembered: 2,
    });
    router.markReady();
    router.handleLink("dirgha://session/a");
    now += 101;
    expect(router.handleLink("dirgha://session/a")).toMatchObject({ status: "navigated" });

    router.handleLink("dirgha://session/b");
    router.handleLink("dirgha://session/c");
    // The two-entry memory now holds `b` and `c`; `a` was evicted.
    expect(router.handleLink("dirgha://session/b")).toMatchObject({ status: "duplicate" });
    expect(router.handleLink("dirgha://session/a")).toMatchObject({ status: "navigated" });
    router.resetDedupe();
    expect(router.handleLink("dirgha://session/c")).toMatchObject({ status: "navigated" });
  });

  it("reports unrecognized links honestly and never navigates or echoes them", () => {
    const navigated: DeepLink[] = [];
    const router = createDeepLinkRouter({ navigate: (link) => navigated.push(link) });
    router.markReady();
    const bad = router.handleLink("dirgha://file/../secret?workspace=ws");
    expect(bad).toMatchObject({ status: "unrecognized", code: "traversal" });
    expect(JSON.stringify(bad)).not.toContain("file/../secret");
    expect(navigated).toEqual([]);
  });
});

describe("renderUnrecognizedLink", () => {
  it("renders an accessible honest alert with dismissal", () => {
    const container = document.createElement("div");
    const onDismiss = vi.fn();
    renderUnrecognizedLink(
      container,
      { code: "unsupported-host", message: "That kind of Dirgha link is not supported." },
      { onDismiss },
    );
    const alert = container.querySelector('[role="alert"]');
    expect(alert).not.toBeNull();
    expect(alert?.getAttribute("aria-live")).toBe("assertive");
    expect(container.textContent).toContain("Link not recognized");
    expect(container.textContent).toContain("That kind of Dirgha link is not supported.");
    const button = container.querySelector("button");
    expect(button?.type).toBe("button");
    expect(button?.getAttribute("aria-label")).toBe("Dismiss unrecognized link message");
    button?.click();
    expect(onDismiss).toHaveBeenCalledTimes(1);
  });

  it("renders message text without interpreting markup", () => {
    const container = document.createElement("div");
    renderUnrecognizedLink(container, {
      code: "malformed",
      message: '<img src=x onerror="alert(1)">',
    });
    expect(container.querySelector("img")).toBeNull();
    expect(container.textContent).toContain("<img src=x");
  });
});
