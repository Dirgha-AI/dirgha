import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { findSubcommand } from "../index.js";
import {
  BrowserGateDeniedError,
  browserSubcommand,
  buildCdpMessage,
  buildClickExpression,
  buildFocusExpression,
  CdpClient,
  daemonStartArgs,
  executeBrowserActions,
  formatCompletedActions,
  isCdpMessageForSession,
  isPageLoadEvent,
  parseBrowserArgs,
  parseDaemonJson,
  parseEvaluateStringValue,
  resolveScreenshotPath,
  resolveTinybrowserBinary,
  screenshotFileName,
  shouldRetryWithoutSandbox,
  type BrowserActionSpec,
  type CdpSocketLike,
} from "../browser.js";

function captureStream(stream: NodeJS.WriteStream): { text(): string; restore(): void } {
  const chunks: string[] = [];
  const spy = vi.spyOn(stream, "write").mockImplementation((chunk: unknown) => {
    chunks.push(String(chunk));
    return true;
  });
  return { text: () => chunks.join(""), restore: () => spy.mockRestore() };
}

class FakeSocket implements CdpSocketLike {
  readonly sent: string[] = [];
  closed = false;
  private readonly listeners = new Map<string, Array<(event: unknown) => void>>();

  send(data: string): void {
    this.sent.push(data);
  }
  close(): void {
    this.closed = true;
    this.emit("close", {});
  }
  addEventListener(type: string, listener: (event: unknown) => void): void {
    const list = this.listeners.get(type) ?? [];
    list.push(listener);
    this.listeners.set(type, list);
  }
  emit(type: string, event: unknown): void {
    for (const listener of this.listeners.get(type) ?? []) listener(event);
  }
  emitMessage(message: unknown): void {
    this.emit("message", { data: JSON.stringify(message) });
  }
  sentJson(): Array<Record<string, unknown>> {
    return this.sent.map((s) => JSON.parse(s) as Record<string, unknown>);
  }
}

/**
 * Drive a CdpClient over FakeSocket: every sent CDP request gets an
 * automatic response from `handler` (keyed off method/expression), so
 * sequential flows in executeBrowserActions can run to completion.
 */
function installAutoResponder(
  socket: FakeSocket,
  handler: (message: Record<string, unknown>) => unknown,
): void {
  const originalSend = socket.send.bind(socket);
  socket.send = (data: string): void => {
    originalSend(data);
    const message = JSON.parse(data) as Record<string, unknown>;
    const result = handler(message);
    queueMicrotask(() => {
      socket.emitMessage({
        id: message.id,
        ...(typeof message.sessionId === "string" ? { sessionId: message.sessionId } : {}),
        result,
      });
    });
  };
}

interface FakePageState {
  /** Selectors querySelector() "finds" in the fake page. */
  present: Set<string>;
  href: string;
  /** Set href after a successful click on this selector (click navigates). */
  hrefAfterClick?: Map<string, string>;
}

function fakePageHandler(state: FakePageState) {
  return (message: Record<string, unknown>): unknown => {
    const params = (message.params ?? {}) as Record<string, unknown>;
    if (message.method === "Runtime.evaluate") {
      const expression = String(params.expression ?? "");
      if (expression.includes("location.href")) {
        return { result: { type: "string", value: state.href } };
      }
      if (expression.includes("document.querySelector(")) {
        for (const selector of state.present) {
          if (expression.includes(JSON.stringify(selector))) {
            const after = state.hrefAfterClick?.get(selector);
            if (after && expression.includes(".click()")) state.href = after;
            return { result: { type: "string", value: "ok" } };
          }
        }
        return {
          exceptionDetails: {
            text: "Uncaught",
            exception: { description: "Error: dirgha browser: selector not found" },
          },
        };
      }
      return { result: { type: "string", value: "" } };
    }
    // Input.insertText and anything else: succeed with an empty result.
    return {};
  };
}

const allowAllGate = async (): Promise<{
  allowed: boolean;
  requiresApproval: boolean;
  enforce: boolean;
  reason: string;
}> => ({ allowed: true, requiresApproval: false, enforce: false, reason: "" });

const ENV_KEYS = [
  "PATH",
  "TINYBROWSER_BINARY",
  "DIRGHA_LOKAHI_MODE",
  "DIRGHA_LOKAHI_MANIFEST",
  "DIRGHA_PROFILE",
] as const;

let cwd: string;
let emptyPathDir: string;
let savedEnv: Record<string, string | undefined>;

beforeEach(() => {
  savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  cwd = mkdtempSync(join(tmpdir(), "dirgha-browser-cwd-"));
  emptyPathDir = mkdtempSync(join(tmpdir(), "dirgha-browser-empty-path-"));
  delete process.env.TINYBROWSER_BINARY;
  delete process.env.DIRGHA_LOKAHI_MODE;
  delete process.env.DIRGHA_LOKAHI_MANIFEST;
  delete process.env.DIRGHA_PROFILE;
});

afterEach(() => {
  vi.restoreAllMocks();
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
  rmSync(cwd, { recursive: true, force: true });
  rmSync(emptyPathDir, { recursive: true, force: true });
});

describe("dirgha browser subcommand (pure helpers)", () => {
  it("is registered", () => {
    expect(findSubcommand("browser")?.name).toBe("browser");
  });

  it("--help/-h exit 0 with usage and zero side effects (no binary probe)", async () => {
    // Even with a bogus binary + empty PATH, help must not probe anything.
    process.env.TINYBROWSER_BINARY = join(cwd, "definitely-not-tinybrowser.exe");
    process.env.PATH = emptyPathDir;

    const out = captureStream(process.stdout);
    const err = captureStream(process.stderr);
    const code = await browserSubcommand.run(["https://example.com", "--help"], { cwd });
    const codeShort = await browserSubcommand.run(["-h"], { cwd });
    out.restore();
    err.restore();

    expect(code).toBe(0);
    expect(codeShort).toBe(0);
    expect(out.text()).toContain("dirgha browser <url>");
    expect(out.text()).toContain("--screenshot");
    expect(out.text()).toContain("--out-dir");
    expect(out.text()).toContain("--binary");
    expect(out.text()).toContain("--timeout");
    expect(out.text()).toContain("--click");
    expect(out.text()).toContain("--type");
    expect(err.text()).toBe("");
    // Zero side effects: nothing written into cwd (no screenshots, no config).
    expect(readdirSync(cwd)).toEqual([]);
  });

  it("parses daemon start JSON {url,pid,port} and tolerates preamble lines", () => {
    expect(
      parseDaemonJson(
        '{"profile":"default","pid":12345,"host":"127.0.0.1","port":41234,"url":"http://127.0.0.1:41234"}',
      ),
    ).toMatchObject({ pid: 12345, port: 41234, url: "http://127.0.0.1:41234" });

    expect(
      parseDaemonJson('some preamble\n{"pid":7,"port":9999,"url":"http://127.0.0.1:9999"}\n'),
    ).toMatchObject({ pid: 7, port: 9999 });

    // Port derivation both ways.
    expect(parseDaemonJson('{"pid":1,"url":"http://127.0.0.1:5555"}').port).toBe(5555);
    expect(parseDaemonJson('{"pid":2,"port":6666}').url).toBe("http://127.0.0.1:6666");

    expect(() => parseDaemonJson("not json at all")).toThrow(/daemon/);
    expect(() => parseDaemonJson("{}")).toThrow(/daemon/);
  });

  it("only retries daemon start without sandbox on a Landlock failure", () => {
    expect(daemonStartArgs(false)).toEqual(["daemon", "start"]);
    expect(daemonStartArgs(true)).toEqual(["daemon", "start", "--no-sandbox"]);
    expect(shouldRetryWithoutSandbox("error: Landlock requires kernel >= 5.13")).toBe(true);
    expect(shouldRetryWithoutSandbox("address already in use")).toBe(false);
  });

  it("frames CDP messages with sessionId only for flattened-session commands", () => {
    expect(buildCdpMessage(1, "Target.createTarget", { url: "about:blank" })).toEqual({
      id: 1,
      method: "Target.createTarget",
      params: { url: "about:blank" },
    });
    expect(buildCdpMessage(2, "Page.navigate", { url: "https://example.com" }, "sess-9")).toEqual({
      id: 2,
      method: "Page.navigate",
      params: { url: "https://example.com" },
      sessionId: "sess-9",
    });
    expect(
      buildCdpMessage(3, "Target.attachToTarget", { targetId: "t1", flatten: true }),
    ).not.toHaveProperty("sessionId");
  });

  it("routes load events strictly by sessionId", () => {
    const ev = { method: "Page.loadEventFired", sessionId: "sess-9", params: {} };
    expect(isCdpMessageForSession(ev, "sess-9")).toBe(true);
    expect(isCdpMessageForSession(ev, "other")).toBe(false);
    expect(isPageLoadEvent(ev, "sess-9")).toBe(true);
    expect(isPageLoadEvent(ev, "other")).toBe(false);
    expect(isPageLoadEvent({ method: "Page.frameNavigated", sessionId: "sess-9" }, "sess-9")).toBe(false);
    // A session-scoped waiter must not accept a session-less event.
    expect(isPageLoadEvent({ method: "Page.loadEventFired" }, "sess-9")).toBe(false);
  });

  it("CdpClient sends sessionId and ignores events for other sessions", async () => {
    const socket = new FakeSocket();
    const client = new CdpClient(socket);

    const navPromise = client.request("Page.navigate", { url: "https://example.com" }, "sess-9", 5_000);
    const loadPromise = client.waitForEvent("Page.loadEventFired", "sess-9", 5_000);
    // Avoid an unhandled rejection if an assertion below fails first.
    loadPromise.catch(() => undefined);
    navPromise.catch(() => undefined);

    const sent = socket.sentJson();
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ method: "Page.navigate", sessionId: "sess-9" });
    const navId = sent[0].id as number;

    // Wrong-session load event must be ignored.
    socket.emitMessage({ method: "Page.loadEventFired", sessionId: "other-session", params: {} });
    // Matching navigate response resolves the request.
    socket.emitMessage({ id: navId, sessionId: "sess-9", result: {} });
    await expect(navPromise).resolves.toEqual({});

    socket.emitMessage({ method: "Page.loadEventFired", sessionId: "sess-9", params: { ts: 1 } });
    await expect(loadPromise).resolves.toEqual({ ts: 1 });

    client.close();
  });

  it("CdpClient rejects requests on a CDP error frame", async () => {
    const socket = new FakeSocket();
    const client = new CdpClient(socket);
    const promise = client.request("Page.navigate", { url: "https://example.com" }, "s1", 5_000);
    promise.catch(() => undefined);
    const id = socket.sentJson()[0].id as number;
    socket.emitMessage({ id, sessionId: "s1", error: { message: "boom" } });
    await expect(promise).rejects.toThrow(/boom/);
    client.close();
  });

  it("extracts string values from Runtime.evaluate results", () => {
    expect(
      parseEvaluateStringValue({ result: { type: "string", value: "Example Domain" } }),
    ).toBe("Example Domain");
    expect(parseEvaluateStringValue({ result: { type: "undefined" } })).toBe("");
    expect(() =>
      parseEvaluateStringValue({ exceptionDetails: { text: "Uncaught" } }),
    ).toThrow(/Uncaught/);
  });

  it("names screenshots <host>-<timestamp>.png and honours explicit paths", () => {
    const now = new Date("2026-12-07T12:34:56.789Z");
    expect(screenshotFileName("https://example.com/some/path?q=1", now)).toBe(
      "example.com-2026-12-07T12-34-56-789Z.png",
    );
    expect(screenshotFileName("http://127.0.0.1:8080/", now)).toContain("127.0.0.1-");

    expect(
      resolveScreenshotPath({ cwd, url: "https://example.com/", now }),
    ).toBe(join(cwd, "dirgha-browser", "example.com-2026-12-07T12-34-56-789Z.png"));
    expect(
      resolveScreenshotPath({ cwd, url: "https://example.com/", outDir: "shots", now }),
    ).toBe(join(cwd, "shots", "example.com-2026-12-07T12-34-56-789Z.png"));
    expect(
      resolveScreenshotPath({ cwd, url: "https://example.com/", screenshot: "out/my.png", now }),
    ).toBe(join(cwd, "out", "my.png"));
  });

  it("parses --flag=value and --flag value forms, defaults, and rejects bad input", () => {
    expect(
      parseBrowserArgs(["https://example.com", "--json", "--timeout=5000", "--out-dir", "shots"]),
    ).toMatchObject({ url: "https://example.com", json: true, timeoutMs: 5000, outDir: "shots" });
    expect(parseBrowserArgs(["https://example.com"])).toMatchObject({
      url: "https://example.com",
      json: false,
      timeoutMs: 30_000,
    });
    expect(parseBrowserArgs(["https://a.example", "https://b.example"]).error).toContain("exactly one");
    expect(parseBrowserArgs(["https://example.com", "--bogus"]).error).toContain("unknown option");
    expect(parseBrowserArgs(["https://example.com", "--timeout"]).error).toContain("requires a value");
    expect(parseBrowserArgs(["https://example.com", "--timeout", "abc"]).error).toContain("--timeout");
    expect(parseBrowserArgs(["https://example.com", "--timeout", "0"]).error).toContain("--timeout");
  });

  it("parses slice-2 --click/--type (single each, argv order, = forms) and rejects misuse", () => {
    expect(parseBrowserArgs(["https://example.com", "--click", "#btn"])).toMatchObject({
      click: "#btn",
      actions: [{ kind: "click", selector: "#btn" }],
    });
    expect(parseBrowserArgs(["https://example.com", "--click=#btn"])).toMatchObject({
      click: "#btn",
    });
    expect(
      parseBrowserArgs(["https://example.com", "--type", "#q", "hello world"]),
    ).toMatchObject({
      typeSelector: "#q",
      typeText: "hello world",
      actions: [{ kind: "type", selector: "#q", text: "hello world" }],
    });
    expect(parseBrowserArgs(["https://example.com", "--type=#q", "hi"])).toMatchObject({
      typeSelector: "#q",
      typeText: "hi",
    });
    // Actions keep argv order when both flags are present.
    expect(
      parseBrowserArgs(["https://example.com", "--type", "#q", "hi", "--click", "#go"]).actions,
    ).toEqual([
      { kind: "type", selector: "#q", text: "hi" },
      { kind: "click", selector: "#go" },
    ]);
    expect(parseBrowserArgs(["https://example.com"]).actions).toEqual([]);

    // Slice-2 limits: at most one of each.
    expect(
      parseBrowserArgs(["https://example.com", "--click", "#a", "--click", "#b"]).error,
    ).toContain("--click");
    expect(
      parseBrowserArgs(["https://example.com", "--type", "#a", "x", "--type", "#b", "y"]).error,
    ).toContain("--type");

    // Missing values.
    expect(parseBrowserArgs(["https://example.com", "--click"]).error).toContain("--click");
    expect(parseBrowserArgs(["https://example.com", "--type"]).error).toContain("--type");
    expect(parseBrowserArgs(["https://example.com", "--type", "#q"]).error).toContain("--type");
    expect(parseBrowserArgs(["https://example.com", "--type", "#q", "--json"]).error).toContain(
      "--type",
    );
  });

  it("builds click/focus expressions with JSON-escaped selectors and not-found errors", () => {
    const click = buildClickExpression(`a"b`);
    expect(click).toContain(`document.querySelector(${JSON.stringify(`a"b`)})`);
    expect(click).toContain(".click()");
    expect(click).toContain("click selector not found");

    const focus = buildFocusExpression("#q");
    expect(focus).toContain(`document.querySelector("#q")`);
    expect(focus).toContain("scrollIntoView");
    expect(focus).toContain(".focus()");
    expect(focus).toContain("type selector not found");
    // Typing itself is CDP Input.insertText, not part of the focus expression.
    expect(focus).not.toContain("execCommand");
  });

  it("resolves the binary as --binary > $TINYBROWSER_BINARY > PATH name", () => {
    const env = { TINYBROWSER_BINARY: "/env/tinybrowser" } as NodeJS.ProcessEnv;
    expect(resolveTinybrowserBinary({ explicit: "/flag/tinybrowser", env })).toBe("/flag/tinybrowser");
    expect(resolveTinybrowserBinary({ env })).toBe("/env/tinybrowser");
    expect(resolveTinybrowserBinary({ env: {} as NodeJS.ProcessEnv })).toBe("tinybrowser");
  });
});

describe("dirgha browser gated actions (fake CDP socket)", () => {
  it("gates then executes click+type in order, refreshes URL, records actions without the typed text", async () => {
    const socket = new FakeSocket();
    const state: FakePageState = {
      present: new Set(["#btn", "#q"]),
      href: "https://example.com/start",
      hrefAfterClick: new Map([["#btn", "https://example.com/after-click"]]),
    };
    installAutoResponder(socket, fakePageHandler(state));
    const client = new CdpClient(socket);

    const gateCalls: Array<{ kind: string; selector: string; url: string }> = [];
    const result = await executeBrowserActions({
      client,
      sessionId: "sess-9",
      actions: [
        { kind: "click", selector: "#btn" },
        { kind: "type", selector: "#q", text: "hello typed text" },
      ],
      timeoutMs: 5_000,
      currentUrl: state.href,
      gateCheck: async (action: BrowserActionSpec, url: string) => {
        gateCalls.push({ kind: action.kind, selector: action.selector, url });
        return { allowed: true, requiresApproval: false, enforce: false, reason: "" };
      },
      refreshCurrentUrlFromPage: true,
    });

    expect(result.actions).toEqual([
      { kind: "click", selector: "#btn", ok: true },
      { kind: "type", selector: "#q", ok: true },
    ]);
    // Each action gated immediately before it ran; the type gate saw the
    // post-click URL (location.href refreshed after the click).
    expect(gateCalls).toEqual([
      { kind: "click", selector: "#btn", url: "https://example.com/start" },
      { kind: "type", selector: "#q", url: "https://example.com/after-click" },
    ]);
    expect(result.currentUrl).toBe("https://example.com/after-click");

    const sent = socket.sentJson();
    const methods = sent.map((m) => m.method);
    expect(methods).toEqual([
      "Runtime.evaluate", // click expression
      "Runtime.evaluate", // location.href refresh
      "Runtime.evaluate", // focus expression
      "Input.insertText", // typed text
      "Runtime.evaluate", // location.href refresh
    ]);
    expect(sent[0].sessionId).toBe("sess-9");
    expect(String((sent[0].params as Record<string, unknown>).expression)).toContain(
      'document.querySelector("#btn")',
    );
    expect(sent[3].params).toEqual({ text: "hello typed text" });
    // Typed text never leaks into the recorded result (gate input / --json).
    expect(JSON.stringify(result)).not.toContain("hello typed text");
    // Screenshot is the caller's step after actions; the helper never sends it.
    expect(methods).not.toContain("Page.captureScreenshot");

    client.close();
  });

  it("click selector not found throws a clear plain error (-> exit 1 in run()) and sends nothing else", async () => {
    const socket = new FakeSocket();
    installAutoResponder(
      socket,
      fakePageHandler({ present: new Set(), href: "https://example.com/" }),
    );
    const client = new CdpClient(socket);

    let caught: unknown;
    try {
      await executeBrowserActions({
        client,
        sessionId: "sess-9",
        actions: [{ kind: "click", selector: "#missing" }],
        timeoutMs: 5_000,
        currentUrl: "https://example.com/",
        gateCheck: allowAllGate,
      });
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(Error);
    expect(caught).not.toBeInstanceOf(BrowserGateDeniedError);
    expect((caught as Error).message).toContain("selector not found");
    expect((caught as Error).message).toContain("#missing");
    // Only the click evaluate was sent: no insertText, and (in run(), where
    // the screenshot follows this step) no Page.captureScreenshot.
    expect(socket.sentJson().map((m) => m.method)).toEqual(["Runtime.evaluate"]);

    client.close();
  });

  it("type selector not found throws before any Input.insertText", async () => {
    const socket = new FakeSocket();
    installAutoResponder(
      socket,
      fakePageHandler({ present: new Set(["#other"]), href: "https://example.com/" }),
    );
    const client = new CdpClient(socket);

    await expect(
      executeBrowserActions({
        client,
        sessionId: "sess-9",
        actions: [{ kind: "type", selector: "#q", text: "hi" }],
        timeoutMs: 5_000,
        currentUrl: "https://example.com/",
        gateCheck: allowAllGate,
      }),
    ).rejects.toThrow(/selector not found/);
    expect(socket.sentJson().map((m) => m.method)).toEqual(["Runtime.evaluate"]);

    client.close();
  });

  it("gate deny mid-sequence stops before the denied action, reporting completed actions (-> exit 3, no screenshot in run())", async () => {
    const socket = new FakeSocket();
    installAutoResponder(
      socket,
      fakePageHandler({
        present: new Set(["#btn", "#q"]),
        href: "https://example.com/",
      }),
    );
    const client = new CdpClient(socket);

    let caught: unknown;
    try {
      await executeBrowserActions({
        client,
        sessionId: "sess-9",
        actions: [
          { kind: "click", selector: "#btn" },
          { kind: "type", selector: "#q", text: "hi" },
        ],
        timeoutMs: 5_000,
        currentUrl: "https://example.com/",
        gateCheck: async (action) =>
          action.kind === "type"
            ? { allowed: false, requiresApproval: false, enforce: true, reason: "lokahi deny (test)" }
            : { allowed: true, requiresApproval: false, enforce: false, reason: "" },
        refreshCurrentUrlFromPage: true,
      });
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(BrowserGateDeniedError);
    const denied = caught as BrowserGateDeniedError;
    expect(denied.message).toContain("lokahi deny (test)");
    expect(denied.completed).toEqual([{ kind: "click", selector: "#btn", ok: true }]);
    expect(formatCompletedActions(denied.completed)).toContain('#btn');
    // The denied type action never reached the page: click evaluate +
    // URL refresh only, no focus evaluate and no Input.insertText.
    expect(socket.sentJson().map((m) => m.method)).toEqual([
      "Runtime.evaluate",
      "Runtime.evaluate",
    ]);

    client.close();
  });

  it("enforce-mode requiresApproval blocks the action before execution; advisory proceeds with a note", async () => {
    // Enforce: blocked, nothing sent to the page.
    const socketEnforce = new FakeSocket();
    installAutoResponder(
      socketEnforce,
      fakePageHandler({ present: new Set(["#btn"]), href: "https://example.com/" }),
    );
    const clientEnforce = new CdpClient(socketEnforce);
    await expect(
      executeBrowserActions({
        client: clientEnforce,
        sessionId: "sess-9",
        actions: [{ kind: "click", selector: "#btn" }],
        timeoutMs: 5_000,
        currentUrl: "https://example.com/",
        gateCheck: async () => ({
          allowed: true,
          requiresApproval: true,
          enforce: true,
          reason: "escalate (test)",
        }),
      }),
    ).rejects.toThrow(/approval required/);
    expect(socketEnforce.sentJson()).toEqual([]);
    clientEnforce.close();

    // Advisory (enforce:false): proceeds, with the loud note surfaced.
    const socketAdvisory = new FakeSocket();
    installAutoResponder(
      socketAdvisory,
      fakePageHandler({ present: new Set(["#btn"]), href: "https://example.com/" }),
    );
    const clientAdvisory = new CdpClient(socketAdvisory);
    const notes: string[] = [];
    const result = await executeBrowserActions({
      client: clientAdvisory,
      sessionId: "sess-9",
      actions: [{ kind: "click", selector: "#btn" }],
      timeoutMs: 5_000,
      currentUrl: "https://example.com/",
      gateCheck: async () => ({
        allowed: true,
        requiresApproval: true,
        enforce: false,
        reason: "escalate (test)",
      }),
      onAdvisoryNote: (msg) => notes.push(msg),
    });
    expect(result.actions).toEqual([{ kind: "click", selector: "#btn", ok: true }]);
    expect(notes.join("")).toContain("would require approval");
    expect(notes.join("")).toContain("click");
    clientAdvisory.close();
  });
});

describe("dirgha browser subcommand (hermetic integration)", () => {
  it("binary absent (PATH = empty dir) exits 2 with install guidance, no spawn target written", async () => {
    process.env.PATH = emptyPathDir;
    delete process.env.TINYBROWSER_BINARY;

    const out = captureStream(process.stdout);
    const err = captureStream(process.stderr);
    const code = await browserSubcommand.run(["https://example.com", "--json"], { cwd });
    out.restore();
    err.restore();

    expect(code).toBe(2);
    expect(out.text()).toBe("");
    expect(err.text()).toContain("https://github.com/tinybrowser-dev/tinybrowser");
    expect(err.text()).toContain("https://github.com/tinybrowser-dev/tinybrowser/releases");
    expect(err.text()).toContain("never downloads");
    // No screenshot (or anything else) was produced.
    expect(readdirSync(cwd)).toEqual([]);
    expect(existsSync(join(cwd, "dirgha-browser"))).toBe(false);
  });

  it("permission-gate deny exits 3 with the reason, no screenshot, before any binary probe", async () => {
    // Enforce mode + a missing Lokahi manifest => deterministic deny via
    // createRuntimePermissionEngine.checkCall (browser/network intent).
    process.env.DIRGHA_LOKAHI_MODE = "enforce";
    process.env.DIRGHA_LOKAHI_MANIFEST = join(cwd, "missing-manifest.json");
    // PATH deliberately broken too: if the binary probe ran first we'd see
    // exit 2, so exit 3 proves the gate ran before it.
    process.env.PATH = emptyPathDir;
    delete process.env.TINYBROWSER_BINARY;

    const out = captureStream(process.stdout);
    const err = captureStream(process.stderr);
    const code = await browserSubcommand.run(
      ["https://example.com", "--json", "--screenshot", join(cwd, "shot.png")],
      { cwd },
    );
    out.restore();
    err.restore();

    expect(code).toBe(3);
    expect(out.text()).toBe("");
    expect(err.text()).toContain("denied by permission gate");
    expect(err.text()).toContain("lokahi_manifest_missing");
    expect(existsSync(join(cwd, "shot.png"))).toBe(false);
    expect(readdirSync(cwd)).toEqual([]);
  });

  it("permission-gate deny with --click exits 3, no screenshot (enforce fixture pattern)", async () => {
    // Same deterministic enforce deny as the slice-1 gate test, now with a
    // click requested: the run must still exit 3 before any binary probe,
    // and no screenshot (or click) may happen.
    process.env.DIRGHA_LOKAHI_MODE = "enforce";
    process.env.DIRGHA_LOKAHI_MANIFEST = join(cwd, "missing-manifest.json");
    process.env.PATH = emptyPathDir;
    delete process.env.TINYBROWSER_BINARY;

    const out = captureStream(process.stdout);
    const err = captureStream(process.stderr);
    const code = await browserSubcommand.run(
      [
        "https://example.com",
        "--click",
        "#btn",
        "--json",
        "--screenshot",
        join(cwd, "shot.png"),
      ],
      { cwd },
    );
    out.restore();
    err.restore();

    expect(code).toBe(3);
    expect(out.text()).toBe("");
    expect(err.text()).toContain("denied by permission gate");
    expect(existsSync(join(cwd, "shot.png"))).toBe(false);
    expect(readdirSync(cwd)).toEqual([]);
  });

  it("rejects a missing/invalid URL with exit 1 and usage on stderr", async () => {
    const out = captureStream(process.stdout);
    const err = captureStream(process.stderr);
    const missing = await browserSubcommand.run([], { cwd });
    const invalid = await browserSubcommand.run(["not a url"], { cwd });
    const scheme = await browserSubcommand.run(["file:///etc/passwd"], { cwd });
    out.restore();
    err.restore();

    expect(missing).toBe(1);
    expect(invalid).toBe(1);
    expect(scheme).toBe(1);
    expect(out.text()).toBe("");
    expect(err.text()).toContain("dirgha browser <url>");
    expect(readdirSync(cwd)).toEqual([]);
  });

  // Live-daemon coverage only runs when a real tinybrowser binary is
  // provided via the environment (repo skip convention: skipIf).
  it.skipIf(!process.env.TINYBROWSER_BINARY)(
    "live: navigates via TINYBROWSER_BINARY and writes a PNG (skipped unless TINYBROWSER_BINARY set)",
    async () => {
      const outDir = join(cwd, "shots");
      const out = captureStream(process.stdout);
      const err = captureStream(process.stderr);
      const code = await browserSubcommand.run(
        ["https://example.com", "--json", "--out-dir", outDir, "--timeout", "30000"],
        { cwd },
      );
      out.restore();
      err.restore();

      expect(err.text()).toBe("");
      expect(code).toBe(0);
      const parsed = JSON.parse(out.text()) as Record<string, unknown>;
      expect(Object.keys(parsed).sort()).toEqual([
        "actions",
        "bytes",
        "finalUrl",
        "sandboxDisabled",
        "screenshotPath",
        "title",
        "url",
      ]);
      expect(parsed.actions).toEqual([]);
      expect(parsed.url).toBe("https://example.com");
      expect(typeof parsed.screenshotPath).toBe("string");
      const png = readFileSync(parsed.screenshotPath as string);
      // PNG magic bytes.
      expect([...png.subarray(0, 4)]).toEqual([0x89, 0x50, 0x4e, 0x47]);
      expect(parsed.bytes).toBe(png.length);
    },
    60_000,
  );
});
