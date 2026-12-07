import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { findSubcommand } from "../index.js";
import {
  appendBrowserReceipt,
  BrowserActionExecutionError,
  BrowserGateDeniedError,
  BROWSER_TAB_NAME_RE,
  BROWSER_TAB_REGISTRY_TITLE,
  BROWSER_TAB_REGISTRY_URL,
  browserSubcommand,
  buildBrowserResult,
  buildBrowserTabList,
  buildCdpMessage,
  buildClickExpression,
  buildFocusExpression,
  buildTabRegistryInitExpression,
  buildTabRegistryLookupExpression,
  buildTabRegistryRegisterExpression,
  buildTabRegistryRenameExpression,
  buildTabRegistrySnapshotExpression,
  buildTabRegistryUnregisterExpression,
  BrowserTabGateDeniedError,
  BrowserTabNotFoundError,
  BrowserTabRenameTargetExistsError,
  CdpClient,
  classifyBrowserGateDecision,
  closeNamedBrowserTabs,
  computeBrowserReceiptHash,
  daemonStartArgs,
  executeBrowserActions,
  findBrowserTabRegistryTarget,
  formatCompletedActions,
  gcNamedBrowserTabs,
  isCdpMessageForSession,
  isPageLoadEvent,
  isValidBrowserTabName,
  listNamedBrowserTabs,
  parseBrowserArgs,
  parseBrowserTabRegistrySnapshot,
  parseBrowserTabsArgs,
  parseCdpTargetInfos,
  parseDaemonJson,
  parseEvaluateStringValue,
  renameNamedBrowserTab,
  resolveBrowserTabTarget,
  resolveScreenshotPath,
  resolveTinybrowserBinary,
  screenshotFileName,
  shouldRetryWithoutSandbox,
  verifyBrowserReceipt,
  type BrowserActionSpec,
  type BrowserReceiptAction,
  type BrowserReceiptEntry,
  type CdpSocketLike,
  type CdpTargetInfo,
} from "../browser.js";
import { canonicalizeJcs, sha256Hex } from "../../../safety/lokahi-crypto.js";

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

      // Slice 5 (same skipIf guard): two named tabs drive different
      // tabs concurrently and the same name is reused. The FakeSocket
      // resolution tests below prove target reuse precisely; here we
      // assert the live end-to-end shape (tab key, distinct finalUrls,
      // PNGs written, daemon/tabs left alive by design).
      const runNamedTab = async (tab: string, url: string, shotName: string) => {
        const o = captureStream(process.stdout);
        const e = captureStream(process.stderr);
        const c = await browserSubcommand.run(
          [url, "--json", "--tab", tab, "--screenshot", join(outDir, shotName), "--timeout", "30000"],
          { cwd },
        );
        o.restore();
        e.restore();
        expect(e.text()).toBe("");
        expect(c).toBe(0);
        return JSON.parse(o.text()) as Record<string, unknown>;
      };
      const alpha1 = await runNamedTab("alpha", "https://example.com", "alpha1.png");
      const beta = await runNamedTab("beta", "https://example.org", "beta.png");
      const alpha2 = await runNamedTab("alpha", "https://example.com", "alpha2.png");
      expect(alpha1.tab).toBe("alpha");
      expect(beta.tab).toBe("beta");
      expect(alpha2.tab).toBe("alpha");
      expect(alpha1.finalUrl).toContain("example.com");
      expect(beta.finalUrl).toContain("example.org");
      expect(alpha2.finalUrl).toContain("example.com");
      for (const parsedTab of [alpha1, beta, alpha2]) {
        const shot = readFileSync(parsedTab.screenshotPath as string);
        expect([...shot.subarray(0, 4)]).toEqual([0x89, 0x50, 0x4e, 0x47]);
        expect(parsedTab.bytes).toBe(shot.length);
      }

      // Slice 6 (same skipIf guard): tabs list shows alpha+beta with
      // current urls, close alpha unregisters it (list then shows only
      // beta — no stale alpha entry), and close all empties the list.
      const runTabs = async (tabsArgv: string[]) => {
        const o = captureStream(process.stdout);
        const e = captureStream(process.stderr);
        const c = await browserSubcommand.run(tabsArgv, { cwd });
        o.restore();
        e.restore();
        return { code: c, out: o.text(), err: e.text() };
      };
      const listed = await runTabs(["tabs", "list", "--json"]);
      expect(listed.code).toBe(0);
      const listedJson = JSON.parse(listed.out) as {
        tabs: Array<{ name: string; targetId: string; url: string | null; title: string | null; stale: boolean }>;
        count: number;
      };
      expect(listedJson.count).toBe(2);
      expect(listedJson.tabs.map((t) => t.name).sort()).toEqual(["alpha", "beta"]);
      const alphaListed = listedJson.tabs.find((t) => t.name === "alpha");
      expect(alphaListed?.stale).toBe(false);
      expect(alphaListed?.url).toContain("example.com");
      const betaListed = listedJson.tabs.find((t) => t.name === "beta");
      expect(betaListed?.stale).toBe(false);
      expect(betaListed?.url).toContain("example.org");

      const closedAlpha = await runTabs(["tabs", "close", "alpha", "--json"]);
      expect(closedAlpha.code).toBe(0);
      expect(JSON.parse(closedAlpha.out)).toMatchObject({
        closed: [{ name: "alpha", stale: false }],
        count: 1,
      });

      const relisted = await runTabs(["tabs", "list", "--json"]);
      expect(relisted.code).toBe(0);
      const relistedJson = JSON.parse(relisted.out) as typeof listedJson;
      expect(relistedJson.count).toBe(1);
      expect(relistedJson.tabs.map((t) => t.name)).toEqual(["beta"]);

      const closedAll = await runTabs(["tabs", "close", "all", "--json"]);
      expect(closedAll.code).toBe(0);
      expect(JSON.parse(closedAll.out)).toMatchObject({
        closed: [{ name: "beta", stale: false }],
        count: 1,
      });

      const emptyListed = await runTabs(["tabs", "list", "--json"]);
      expect(emptyListed.code).toBe(0);
      expect(JSON.parse(emptyListed.out)).toEqual({ tabs: [], count: 0 });

      // Slice 7 (same skipIf guard): navigate alpha -> rename
      // alpha->gamma (same targetId) -> list shows gamma, not alpha ->
      // gc removes nothing (nothing stale) -> close gamma.
      const alphaAgain = await runNamedTab("alpha", "https://example.com", "alpha-rename.png");
      expect(alphaAgain.tab).toBe("alpha");
      const beforeRenameList = await runTabs(["tabs", "list", "--json"]);
      expect(beforeRenameList.code).toBe(0);
      const beforeRenameJson = JSON.parse(beforeRenameList.out) as typeof listedJson;
      const alphaBefore = beforeRenameJson.tabs.find((t) => t.name === "alpha");
      expect(alphaBefore?.stale).toBe(false);

      const renamedLive = await runTabs(["tabs", "rename", "alpha", "gamma", "--json"]);
      expect(renamedLive.code).toBe(0);
      expect(JSON.parse(renamedLive.out)).toMatchObject({
        oldName: "alpha",
        newName: "gamma",
        targetId: alphaBefore?.targetId,
        stale: false,
      });

      const gammaListedRun = await runTabs(["tabs", "list", "--json"]);
      expect(gammaListedRun.code).toBe(0);
      const gammaListedJson = JSON.parse(gammaListedRun.out) as typeof listedJson;
      expect(gammaListedJson.tabs.map((t) => t.name)).toEqual(["gamma"]);
      expect(gammaListedJson.tabs.map((t) => t.name)).not.toContain("alpha");
      const gammaListed = gammaListedJson.tabs.find((t) => t.name === "gamma");
      expect(gammaListed?.targetId).toBe(alphaBefore?.targetId);
      expect(gammaListed?.stale).toBe(false);
      expect(gammaListed?.url).toContain("example.com");

      const gcLive = await runTabs(["tabs", "gc", "--json"]);
      expect(gcLive.code).toBe(0);
      expect(JSON.parse(gcLive.out)).toEqual({ removed: [], count: 0 });

      const closedGamma = await runTabs(["tabs", "close", "gamma", "--json"]);
      expect(closedGamma.code).toBe(0);
      expect(JSON.parse(closedGamma.out)).toMatchObject({
        closed: [{ name: "gamma", targetId: alphaBefore?.targetId, stale: false }],
        count: 1,
      });

      const finalListed = await runTabs(["tabs", "list", "--json"]);
      expect(finalListed.code).toBe(0);
      expect(JSON.parse(finalListed.out)).toEqual({ tabs: [], count: 0 });
    },
    180_000,
  );
});

describe("dirgha browser slice-3 receipts (--receipts)", () => {
  function readReceiptEntries(path: string): BrowserReceiptEntry[] {
    return readFileSync(path, "utf8")
      .split("\n")
      .filter((l) => l.trim().length > 0)
      .map((l) => JSON.parse(l) as BrowserReceiptEntry);
  }

  /** Independent recomputation: RFC-8785 canonical JSON minus `hash`, SHA-256. */
  function recomputeHash(entry: BrowserReceiptEntry): string {
    const { hash, ...rest } = entry;
    return sha256Hex(canonicalizeJcs(rest));
  }

  function denyFixture(): string {
    // Same deterministic enforce deny as the slice-1/2 gate tests.
    process.env.DIRGHA_LOKAHI_MODE = "enforce";
    process.env.DIRGHA_LOKAHI_MANIFEST = join(cwd, "missing-manifest.json");
    process.env.PATH = emptyPathDir;
    delete process.env.TINYBROWSER_BINARY;
    return join(cwd, "receipts.jsonl");
  }

  it("parses --receipts (value and = forms; repeat is last-wins) and rejects a missing value", () => {
    expect(parseBrowserArgs(["https://example.com", "--receipts", "r.jsonl"])).toMatchObject({
      receipts: "r.jsonl",
    });
    expect(parseBrowserArgs(["https://example.com", "--receipts=r.jsonl"]).receipts).toBe("r.jsonl");
    expect(parseBrowserArgs(["https://example.com", "--receipts"]).error).toContain("--receipts");
    expect(
      parseBrowserArgs(["https://example.com", "--receipts", "a.jsonl", "--receipts", "b.jsonl"])
        .receipts,
    ).toBe("b.jsonl");
    expect(parseBrowserArgs(["https://example.com"]).receipts).toBeUndefined();
  });

  it("classifies gate decisions into the receipt gate enum", () => {
    expect(
      classifyBrowserGateDecision({ allowed: true, requiresApproval: false, enforce: false }),
    ).toBe("allow");
    expect(
      classifyBrowserGateDecision({ allowed: true, requiresApproval: true, enforce: false }),
    ).toBe("approval-advisory");
    expect(
      classifyBrowserGateDecision({ allowed: true, requiresApproval: true, enforce: true }),
    ).toBe("blocked-enforce");
    expect(
      classifyBrowserGateDecision({ allowed: false, requiresApproval: false, enforce: true }),
    ).toBe("denied");
  });

  it("buildBrowserResult keeps slice-1/2 keys and adds receipt keys only together", () => {
    const base = {
      url: "https://example.com",
      finalUrl: "https://example.com/",
      title: "Example",
      screenshotPath: "/tmp/shot.png",
      bytes: 123,
      sandboxDisabled: false,
      actions: [{ kind: "click" as const, selector: "#btn", ok: true }],
    };
    const plain = buildBrowserResult(base);
    expect(Object.keys(plain)).toEqual([
      "url",
      "finalUrl",
      "title",
      "screenshotPath",
      "bytes",
      "sandboxDisabled",
      "actions",
    ]);
    const withReceipt = buildBrowserResult({
      ...base,
      receiptPath: "/tmp/r.jsonl",
      receiptHash: "ab".repeat(32),
    });
    expect(Object.keys(withReceipt)).toEqual([
      "url",
      "finalUrl",
      "title",
      "screenshotPath",
      "bytes",
      "sandboxDisabled",
      "actions",
      "receiptPath",
      "receiptHash",
    ]);
    expect(withReceipt.receiptPath).toBe("/tmp/r.jsonl");
    expect(withReceipt.receiptHash).toBe("ab".repeat(32));
    // A lone receipt field does not leak a half-populated pair.
    expect(buildBrowserResult({ ...base, receiptPath: "/tmp/r.jsonl" })).toEqual(plain);
  });

  it("genesis entry verifies by recomputation, second entry chains, tampering is detectable", async () => {
    const path = join(cwd, "receipts.jsonl");
    const first = await appendBrowserReceipt({
      path,
      url: "https://example.com",
      finalUrl: "https://example.com/",
      actions: [{ kind: "goto", selector: null, ok: true, gate: "allow" }],
      outcome: "completed",
      exitCode: 0,
      now: new Date("2026-12-07T00:00:00.000Z"),
    });
    expect(first.v).toBe(1);
    expect(first.ts).toBe("2026-12-07T00:00:00.000Z");
    expect(first.prevHash).toBeNull();
    expect(recomputeHash(first)).toBe(first.hash);
    expect(computeBrowserReceiptHash(first)).toBe(first.hash);
    expect(verifyBrowserReceipt(first)).toBe(true);
    expect(readReceiptEntries(path)).toEqual([first]);

    const second = await appendBrowserReceipt({
      path,
      url: "https://example.com/blocked",
      finalUrl: null,
      actions: [{ kind: "goto", selector: null, ok: false, gate: "denied" }],
      outcome: "blocked",
      exitCode: 3,
    });
    expect(second.prevHash).toBe(first.hash);
    expect(recomputeHash(second)).toBe(second.hash);
    expect(verifyBrowserReceipt(second)).toBe(true);
    expect(readReceiptEntries(path)).toHaveLength(2);

    // Tamper detection: editing a stored field breaks recomputation.
    const tampered = { ...first, exitCode: 99 };
    expect(recomputeHash(tampered)).not.toBe(first.hash);
    expect(verifyBrowserReceipt(tampered)).toBe(false);
    const lines = readFileSync(path, "utf8").split("\n").filter((l) => l.trim().length > 0);
    const editedFirst = { ...(JSON.parse(lines[0]) as BrowserReceiptEntry), outcome: "blocked" };
    lines[0] = JSON.stringify(editedFirst);
    writeFileSync(path, `${lines.join("\n")}\n`, "utf8");
    const onDisk = readReceiptEntries(path)[0];
    expect(recomputeHash(onDisk)).not.toBe(onDisk.hash);
    expect(verifyBrowserReceipt(onDisk)).toBe(false);
  });

  it("executeBrowserActions records blocked-enforce mid-sequence and stops (no screenshot, no insertText)", async () => {
    const socket = new FakeSocket();
    installAutoResponder(
      socket,
      fakePageHandler({ present: new Set(["#btn", "#q"]), href: "https://example.com/" }),
    );
    const client = new CdpClient(socket);
    const records: BrowserReceiptAction[] = [];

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
            ? { allowed: true, requiresApproval: true, enforce: true, reason: "escalate (test)" }
            : { allowed: true, requiresApproval: false, enforce: false, reason: "" },
        onReceiptAction: (r) => records.push(r),
        refreshCurrentUrlFromPage: true,
      });
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(BrowserGateDeniedError);
    const denied = caught as BrowserGateDeniedError;
    expect(records).toEqual([
      { kind: "click", selector: "#btn", ok: true, gate: "allow" },
      { kind: "type", selector: "#q", ok: false, gate: "blocked-enforce" },
    ]);
    expect(denied.receiptActions).toEqual(records);
    expect(denied.completed).toEqual([{ kind: "click", selector: "#btn", ok: true }]);
    const methods = socket.sentJson().map((m) => m.method);
    expect(methods).not.toContain("Page.captureScreenshot");
    expect(methods).not.toContain("Input.insertText");
    client.close();
  });

  it("executeBrowserActions records approval-advisory + allow, and typed text never reaches the receipt file", async () => {
    const socket = new FakeSocket();
    installAutoResponder(
      socket,
      fakePageHandler({ present: new Set(["#btn", "#q"]), href: "https://example.com/" }),
    );
    const client = new CdpClient(socket);
    const records: BrowserReceiptAction[] = [];
    const secret = "s3cret-typed-value-do-not-record";

    const result = await executeBrowserActions({
      client,
      sessionId: "sess-9",
      actions: [
        { kind: "click", selector: "#btn" },
        { kind: "type", selector: "#q", text: secret },
      ],
      timeoutMs: 5_000,
      currentUrl: "https://example.com/",
      gateCheck: async (action) =>
        action.kind === "type"
          ? { allowed: true, requiresApproval: true, enforce: false, reason: "advisory (test)" }
          : { allowed: true, requiresApproval: false, enforce: false, reason: "" },
      onReceiptAction: (r) => records.push(r),
      refreshCurrentUrlFromPage: true,
    });

    expect(records).toEqual([
      { kind: "click", selector: "#btn", ok: true, gate: "allow" },
      { kind: "type", selector: "#q", ok: true, gate: "approval-advisory" },
    ]);
    expect(result.receiptActions).toEqual(records);
    expect(JSON.stringify(records)).not.toContain(secret);

    const path = join(cwd, "receipts.jsonl");
    const entry = await appendBrowserReceipt({
      path,
      url: "https://example.com/",
      finalUrl: "https://example.com/",
      actions: [{ kind: "goto", selector: null, ok: true, gate: "allow" }, ...records],
      outcome: "completed",
      exitCode: 0,
    });
    expect(verifyBrowserReceipt(entry)).toBe(true);
    const bytes = readFileSync(path, "utf8");
    expect(bytes).not.toContain(secret);
    expect(bytes).toContain("#q");
    client.close();
  });

  it("executeBrowserActions selector-not-found records ok:false with its allow gate (-> error entry upstream)", async () => {
    const socket = new FakeSocket();
    installAutoResponder(
      socket,
      fakePageHandler({ present: new Set(), href: "https://example.com/" }),
    );
    const client = new CdpClient(socket);
    const records: BrowserReceiptAction[] = [];

    let caught: unknown;
    try {
      await executeBrowserActions({
        client,
        sessionId: "sess-9",
        actions: [{ kind: "click", selector: "#missing" }],
        timeoutMs: 5_000,
        currentUrl: "https://example.com/",
        gateCheck: allowAllGate,
        onReceiptAction: (r) => records.push(r),
      });
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(BrowserActionExecutionError);
    expect(caught).not.toBeInstanceOf(BrowserGateDeniedError);
    expect((caught as Error).message).toContain("selector not found");
    expect(records).toEqual([
      { kind: "click", selector: "#missing", ok: false, gate: "allow" },
    ]);
    expect((caught as BrowserActionExecutionError).receiptActions).toEqual(records);
    expect(socket.sentJson().map((m) => m.method)).toEqual(["Runtime.evaluate"]);
    client.close();
  });

  it("gate-denied run appends a blocked genesis entry, no screenshot, typed secret absent from file bytes", async () => {
    const receiptsPath = denyFixture();
    const secret = "another-typed-secret-zzz";
    const out = captureStream(process.stdout);
    const err = captureStream(process.stderr);
    const code = await browserSubcommand.run(
      [
        "https://example.com",
        "--click",
        "#btn",
        "--type",
        "#q",
        secret,
        "--json",
        "--screenshot",
        join(cwd, "shot.png"),
        "--receipts",
        receiptsPath,
      ],
      { cwd },
    );
    out.restore();
    err.restore();

    expect(code).toBe(3);
    expect(out.text()).toBe("");
    expect(err.text()).toContain("denied by permission gate");
    expect(existsSync(join(cwd, "shot.png"))).toBe(false);
    expect(readdirSync(cwd)).toEqual(["receipts.jsonl"]);

    const entries = readReceiptEntries(receiptsPath);
    expect(entries).toHaveLength(1);
    const [entry] = entries;
    expect(entry.v).toBe(1);
    expect(entry.url).toBe("https://example.com");
    expect(entry.finalUrl).toBeNull();
    expect(entry.actions).toEqual([
      { kind: "goto", selector: null, ok: false, gate: "denied" },
    ]);
    expect(entry.outcome).toBe("blocked");
    expect(entry.exitCode).toBe(3);
    expect(entry.prevHash).toBeNull();
    expect(recomputeHash(entry)).toBe(entry.hash);
    expect(verifyBrowserReceipt(entry)).toBe(true);
    expect(readFileSync(receiptsPath, "utf8")).not.toContain(secret);
  });

  it("a second denied run chains prevHash to the first entry's hash", async () => {
    const receiptsPath = denyFixture();
    for (let i = 0; i < 2; i++) {
      const out = captureStream(process.stdout);
      const err = captureStream(process.stderr);
      const code = await browserSubcommand.run(
        ["https://example.com", "--receipts", receiptsPath],
        { cwd },
      );
      out.restore();
      err.restore();
      expect(code).toBe(3);
    }

    const entries = readReceiptEntries(receiptsPath);
    expect(entries).toHaveLength(2);
    expect(entries[0].prevHash).toBeNull();
    expect(entries[1].prevHash).toBe(entries[0].hash);
    expect(entries.every((e) => verifyBrowserReceipt(e))).toBe(true);
  });

  it("binary-absent run (exit 2) records an error entry with the advisory goto verdict", async () => {
    process.env.PATH = emptyPathDir;
    delete process.env.TINYBROWSER_BINARY;
    const receiptsPath = join(cwd, "receipts.jsonl");

    const out = captureStream(process.stdout);
    const err = captureStream(process.stderr);
    const code = await browserSubcommand.run(
      ["https://example.com", "--json", "--receipts", receiptsPath],
      { cwd },
    );
    out.restore();
    err.restore();

    expect(code).toBe(2);
    expect(out.text()).toBe("");
    expect(err.text()).toContain("never downloads");
    const entries = readReceiptEntries(receiptsPath);
    expect(entries).toHaveLength(1);
    expect(entries[0].outcome).toBe("error");
    expect(entries[0].exitCode).toBe(2);
    expect(entries[0].finalUrl).toBeNull();
    // Default (advisory/off) resolution escalates the network goto:
    // the explicit invocation proceeds, recorded as advisory.
    expect(entries[0].actions).toEqual([
      { kind: "goto", selector: null, ok: false, gate: "approval-advisory" },
    ]);
    expect(verifyBrowserReceipt(entries[0])).toBe(true);
  });

  it("missing receipts parent directory fails plain exit 1 before gate/binary and creates nothing", async () => {
    // Deny fixture would exit 3 if the gate ran first; exit 1 proves
    // the receipts preflight precedes gate and binary probe.
    denyFixture();
    const missingDir = join(cwd, "no-such-dir");
    const out = captureStream(process.stdout);
    const err = captureStream(process.stderr);
    const code = await browserSubcommand.run(
      ["https://example.com", "--receipts", join(missingDir, "r.jsonl")],
      { cwd },
    );
    out.restore();
    err.restore();

    expect(code).toBe(1);
    expect(out.text()).toBe("");
    expect(err.text()).toContain("receipts directory does not exist");
    expect(err.text()).toContain(missingDir);
    expect(existsSync(missingDir)).toBe(false);
    expect(readdirSync(cwd)).toEqual([]);
  });

  it("receipt-write failure (path is a directory) warns loudly and preserves the run exit code", async () => {
    const receiptsPath = denyFixture();
    mkdirSync(receiptsPath);
    const out = captureStream(process.stdout);
    const err = captureStream(process.stderr);
    const code = await browserSubcommand.run(
      ["https://example.com", "--receipts", receiptsPath],
      { cwd },
    );
    out.restore();
    err.restore();

    expect(code).toBe(3);
    expect(out.text()).toBe("");
    expect(err.text()).toContain("denied by permission gate");
    expect(err.text()).toContain("warning: failed to write receipt");
    expect(err.text()).toContain("exit 3 unchanged");
  });

  it("corrupt last receipt line warns, preserves exit, and leaves the file untouched", async () => {
    const receiptsPath = denyFixture();
    writeFileSync(receiptsPath, "not json\n", "utf8");
    const out = captureStream(process.stdout);
    const err = captureStream(process.stderr);
    const code = await browserSubcommand.run(
      ["https://example.com", "--receipts", receiptsPath],
      { cwd },
    );
    out.restore();
    err.restore();

    expect(code).toBe(3);
    expect(err.text()).toContain("warning: failed to write receipt");
    expect(readFileSync(receiptsPath, "utf8")).toBe("not json\n");
  });

  it("--help with --receipts shows the flag and writes no receipt (zero side effects)", async () => {
    const receiptsPath = join(cwd, "receipts.jsonl");
    const out = captureStream(process.stdout);
    const err = captureStream(process.stderr);
    const code = await browserSubcommand.run(
      ["https://example.com", "--receipts", receiptsPath, "--help"],
      { cwd },
    );
    out.restore();
    err.restore();

    expect(code).toBe(0);
    expect(out.text()).toContain("--receipts");
    expect(err.text()).toBe("");
    expect(existsSync(receiptsPath)).toBe(false);
    expect(readdirSync(cwd)).toEqual([]);
  });
});

describe("dirgha browser slice-5 named tabs (--tab)", () => {
  /**
   * Fake tinybrowser/CDP daemon for resolution tests: keeps a target
   * list and a per-target registry map, answering getTargets /
   * createTarget / attachToTarget / closeTarget and the registry
   * Runtime.evaluate expressions (keyed off their marker comments).
   */
  function makeFakeTabDaemon(seed?: {
    targets: CdpTargetInfo[];
    registryTargetId: string;
    registryMap: Record<string, string>;
  }) {
    const targets: CdpTargetInfo[] = (seed?.targets ?? []).map((t) => ({ ...t }));
    const registryMaps = new Map<string, Record<string, string>>();
    if (seed) registryMaps.set(seed.registryTargetId, { ...seed.registryMap });
    const sessionToTarget = new Map<string, string>();
    let seq = 0;
    const stringResult = (value: string) => ({ result: { type: "string", value } });
    const quotedStrings = (expression: string): string[] =>
      [...expression.matchAll(/\["((?:[^"\\]|\\.)*)"\]/g)].map((m) => JSON.parse(`"${m[1]}"`) as string);
    const handler = (message: Record<string, unknown>): unknown => {
      const params = (message.params ?? {}) as Record<string, unknown>;
      if (message.method === "Target.getTargets") {
        return { targetInfos: targets.map((t) => ({ ...t })) };
      }
      if (message.method === "Target.createTarget") {
        const targetId = `t-${++seq}`;
        targets.push({
          targetId,
          type: "page",
          url: typeof params.url === "string" ? params.url : "",
          title: "",
        });
        return { targetId };
      }
      if (message.method === "Target.attachToTarget") {
        const targetId = String(params.targetId ?? "");
        const sessionId = `sess-${targetId}`;
        sessionToTarget.set(sessionId, targetId);
        return { sessionId };
      }
      if (message.method === "Target.closeTarget") {
        const targetId = String(params.targetId ?? "");
        const index = targets.findIndex((t) => t.targetId === targetId);
        if (index >= 0) targets.splice(index, 1);
        return { success: true };
      }
      if (message.method === "Runtime.evaluate") {
        const expression = String(params.expression ?? "");
        const targetId = sessionToTarget.get(String(message.sessionId ?? "")) ?? "";
        const target = targets.find((t) => t.targetId === targetId);
        if (expression.includes("dirgha-browser-tab:init")) {
          if (!registryMaps.has(targetId)) registryMaps.set(targetId, {});
          if (target) target.title = BROWSER_TAB_REGISTRY_TITLE;
          return stringResult("ok");
        }
        if (expression.includes("dirgha-browser-tab:lookup")) {
          const name = quotedStrings(expression).at(-1) ?? "";
          return stringResult(registryMaps.get(targetId)?.[name] ?? "");
        }
        if (expression.includes("dirgha-browser-tab:register")) {
          const match = expression.match(
            /\["((?:[^"\\]|\\.)*)"\]\s*=\s*("(?:[^"\\]|\\.)*")/,
          );
          const name = match ? (JSON.parse(`"${match[1]}"`) as string) : "";
          const registeredId = match ? (JSON.parse(match[2]) as string) : "";
          const map = registryMaps.get(targetId) ?? {};
          map[name] = registeredId;
          registryMaps.set(targetId, map);
          return stringResult("ok");
        }
        if (expression.includes("dirgha-browser-tab:snapshot")) {
          return stringResult(JSON.stringify(registryMaps.get(targetId) ?? {}));
        }
        if (expression.includes("dirgha-browser-tab:unregister")) {
          const namesMatch = expression.match(/for \(const n of (\[[^\]]*\])\)/);
          const names: unknown = namesMatch ? JSON.parse(namesMatch[1]) : [];
          const map = registryMaps.get(targetId) ?? {};
          if (Array.isArray(names)) {
            for (const n of names) delete map[String(n)];
          }
          registryMaps.set(targetId, map);
          return stringResult("ok");
        }
        if (expression.includes("dirgha-browser-tab:rename")) {
          const m = expression.match(
            /const oldName = ("(?:[^"\\]|\\.)*"); const newName = ("(?:[^"\\]|\\.)*"); const targetId = ("(?:[^"\\]|\\.)*");/,
          );
          const renameOld = m ? (JSON.parse(m[1]) as string) : "";
          const renameNew = m ? (JSON.parse(m[2]) as string) : "";
          const renameTargetId = m ? (JSON.parse(m[3]) as string) : "";
          const map = registryMaps.get(targetId) ?? {};
          if (map[renameOld] !== renameTargetId) return stringResult("missing");
          if (Object.prototype.hasOwnProperty.call(map, renameNew)) {
            return stringResult("exists");
          }
          delete map[renameOld];
          map[renameNew] = renameTargetId;
          registryMaps.set(targetId, map);
          return stringResult("ok");
        }
        return stringResult("");
      }
      return {};
    };
    return { targets, registryMaps, handler };
  }

  function seededTabDaemon() {
    return makeFakeTabDaemon({
      targets: [
        {
          targetId: "t-reg",
          type: "page",
          url: BROWSER_TAB_REGISTRY_URL,
          title: BROWSER_TAB_REGISTRY_TITLE,
        },
        { targetId: "t-alpha", type: "page", url: "https://example.com/", title: "Example" },
      ],
      registryTargetId: "t-reg",
      registryMap: { alpha: "t-alpha" },
    });
  }

  it("parses --tab (value/= forms, last wins) and rejects invalid names with exit-code-2 parse errors", () => {
    expect(
      parseBrowserArgs(["https://example.com", "--tab", "alpha"]),
    ).toMatchObject({ tab: "alpha" });
    expect(parseBrowserArgs(["https://example.com", "--tab=beta-1_x"]).tab).toBe("beta-1_x");
    expect(parseBrowserArgs(["https://example.com"]).tab).toBeUndefined();
    expect(
      parseBrowserArgs(["https://example.com", "--tab", "a", "--tab", "b"]).tab,
    ).toBe("b");

    expect(isValidBrowserTabName("a")).toBe(true);
    expect(isValidBrowserTabName("A0_-x")).toBe(true);
    expect(isValidBrowserTabName("a".repeat(64))).toBe(true);
    expect(BROWSER_TAB_NAME_RE.test("alpha")).toBe(true);

    const invalid = ["", "-x", "_x", "a b", "a/b", "a.b", "a".repeat(65)];
    for (const bad of invalid) {
      expect(isValidBrowserTabName(bad)).toBe(false);
      const parsed = parseBrowserArgs(["https://example.com", `--tab=${bad}`]);
      expect(parsed.error).toContain("--tab");
      expect(parsed.errorExitCode).toBe(2);
      expect(parsed.tab).toBeUndefined();
    }
    // Space form with an invalid value is rejected the same way.
    const spaced = parseBrowserArgs(["https://example.com", "--tab", "bad name"]);
    expect(spaced.error).toContain("--tab");
    expect(spaced.errorExitCode).toBe(2);
    // Missing value keeps the generic requires-value error (exit 1 path).
    expect(parseBrowserArgs(["https://example.com", "--tab"]).error).toContain("--tab");
  });

  it("--help documents --tab", async () => {
    const out = captureStream(process.stdout);
    const err = captureStream(process.stderr);
    const code = await browserSubcommand.run(["--help"], { cwd });
    out.restore();
    err.restore();
    expect(code).toBe(0);
    expect(out.text()).toContain("--tab <name>");
    expect(err.text()).toBe("");
  });

  it("invalid --tab exits 2 with usage before gate/binary/receipts (no receipt, no files)", async () => {
    // Enforce deny fixture: exit 3 if the gate ran, exit 2 if the binary
    // ran — exit 2 here proves tab validation precedes both.
    process.env.DIRGHA_LOKAHI_MODE = "enforce";
    process.env.DIRGHA_LOKAHI_MANIFEST = join(cwd, "missing-manifest.json");
    process.env.PATH = emptyPathDir;
    delete process.env.TINYBROWSER_BINARY;
    const receiptsPath = join(cwd, "receipts.jsonl");

    const out = captureStream(process.stdout);
    const err = captureStream(process.stderr);
    const code = await browserSubcommand.run(
      ["https://example.com", "--tab", "bad name", "--receipts", receiptsPath],
      { cwd },
    );
    out.restore();
    err.restore();

    expect(code).toBe(2);
    expect(out.text()).toBe("");
    expect(err.text()).toContain("--tab requires a valid tab name");
    expect(err.text()).toContain("dirgha browser <url>");
    expect(existsSync(receiptsPath)).toBe(false);
    expect(readdirSync(cwd)).toEqual([]);
  });

  it("parseCdpTargetInfos / findBrowserTabRegistryTarget / registry expressions", () => {
    expect(
      parseCdpTargetInfos({
        targetInfos: [
          { targetId: "a", type: "page", url: "u", title: "t", openerId: "o", attached: true },
          { nope: 1 },
          null,
          { targetId: "b" },
        ],
      }),
    ).toEqual([
      { targetId: "a", type: "page", url: "u", title: "t", openerId: "o" },
      { targetId: "b" },
    ]);
    expect(parseCdpTargetInfos(null)).toEqual([]);
    expect(parseCdpTargetInfos({})).toEqual([]);
    expect(parseCdpTargetInfos("junk")).toEqual([]);

    const byUrl: CdpTargetInfo = { targetId: "r1", type: "page", url: BROWSER_TAB_REGISTRY_URL };
    const byTitle: CdpTargetInfo = { targetId: "r2", type: "page", title: BROWSER_TAB_REGISTRY_TITLE };
    const browserLevel: CdpTargetInfo = {
      targetId: "r3",
      type: "browser",
      url: BROWSER_TAB_REGISTRY_URL,
    };
    expect(findBrowserTabRegistryTarget([byUrl])).toBe(byUrl);
    expect(findBrowserTabRegistryTarget([byTitle])).toBe(byTitle);
    expect(findBrowserTabRegistryTarget([browserLevel])).toBeUndefined();
    expect(findBrowserTabRegistryTarget([byTitle, byUrl])?.targetId).toBe("r2");
    expect(findBrowserTabRegistryTarget([])).toBeUndefined();

    expect(buildTabRegistryInitExpression()).toContain("dirgha-browser-tab:init");
    expect(buildTabRegistryInitExpression()).toContain(
      `document.title = ${JSON.stringify(BROWSER_TAB_REGISTRY_TITLE)}`,
    );
    expect(buildTabRegistryLookupExpression("alpha")).toContain('"alpha"');
    expect(buildTabRegistryRegisterExpression("alpha", "t-9")).toContain('"t-9"');
    // Names/targetIds are JSON-escaped into the expressions.
    expect(buildTabRegistryLookupExpression(`a"b`)).toContain(JSON.stringify(`a"b`));
  });

  it("resolve creates registry + tab when absent (create/register/attach frames; nothing closed)", async () => {
    const socket = new FakeSocket();
    const daemon = makeFakeTabDaemon();
    installAutoResponder(socket, daemon.handler);
    const client = new CdpClient(socket);

    const res = await resolveBrowserTabTarget({
      client,
      tabName: "alpha",
      timeoutMs: 5_000,
    });

    expect(res.created).toBe(true);
    expect(res.registryTargetId).toBe("t-1");
    expect(res.targetId).toBe("t-2");
    expect(res.sessionId).toBe("sess-t-2");

    const sent = socket.sentJson();
    expect(sent.map((m) => m.method)).toEqual([
      "Target.getTargets",
      "Target.createTarget", // registry
      "Target.attachToTarget", // registry
      "Runtime.evaluate", // registry init
      "Target.getTargets",
      "Runtime.evaluate", // lookup
      "Target.getTargets",
      "Target.createTarget", // the tab
      "Runtime.evaluate", // register
      "Target.attachToTarget", // the tab
    ]);
    expect(sent[1].params).toEqual({ url: BROWSER_TAB_REGISTRY_URL });
    expect(sent[1]).not.toHaveProperty("sessionId");
    expect(sent[3].sessionId).toBe("sess-t-1");
    expect(String((sent[3].params as Record<string, unknown>).expression)).toContain(
      "dirgha-browser-tab:init",
    );
    expect(sent[5].sessionId).toBe("sess-t-1");
    const lookupExpr = String((sent[5].params as Record<string, unknown>).expression);
    expect(lookupExpr).toContain("dirgha-browser-tab:lookup");
    expect(lookupExpr).toContain('"alpha"');
    expect(sent[7].params).toEqual({ url: "about:blank" });
    expect(sent[8].sessionId).toBe("sess-t-1");
    const registerExpr = String((sent[8].params as Record<string, unknown>).expression);
    expect(registerExpr).toContain("dirgha-browser-tab:register");
    expect(registerExpr).toContain('"alpha"');
    expect(registerExpr).toContain('"t-2"');
    expect(sent[9].params).toEqual({ targetId: "t-2", flatten: true });
    // Named tabs are left alive: resolution never closes a target.
    expect(sent.map((m) => m.method)).not.toContain("Target.closeTarget");
    expect(daemon.targets.map((t) => t.targetId)).toEqual(["t-1", "t-2"]);
    expect(daemon.registryMaps.get("t-1")).toEqual({ alpha: "t-2" });

    client.close();
  });

  it("resolve reuses a registered tab (attach only; no create frames)", async () => {
    const socket = new FakeSocket();
    const daemon = seededTabDaemon();
    installAutoResponder(socket, daemon.handler);
    const client = new CdpClient(socket);

    const res = await resolveBrowserTabTarget({
      client,
      tabName: "alpha",
      timeoutMs: 5_000,
    });

    expect(res.created).toBe(false);
    expect(res.targetId).toBe("t-alpha");
    expect(res.registryTargetId).toBe("t-reg");
    expect(res.sessionId).toBe("sess-t-alpha");

    const sent = socket.sentJson();
    expect(sent.map((m) => m.method)).toEqual([
      "Target.getTargets",
      "Target.attachToTarget", // registry
      "Runtime.evaluate", // lookup
      "Target.getTargets",
      "Target.attachToTarget", // existing tab
    ]);
    expect(sent[1].params).toEqual({ targetId: "t-reg", flatten: true });
    expect(sent[2].sessionId).toBe("sess-t-reg");
    expect(sent[4].params).toEqual({ targetId: "t-alpha", flatten: true });
    expect(sent.map((m) => m.method)).not.toContain("Target.createTarget");
    expect(sent.map((m) => m.method)).not.toContain("Target.closeTarget");

    client.close();
  });

  it("resolve re-creates and re-registers when the mapped target is stale (closed)", async () => {
    const socket = new FakeSocket();
    const daemon = makeFakeTabDaemon({
      targets: [
        {
          targetId: "t-reg",
          type: "page",
          url: BROWSER_TAB_REGISTRY_URL,
          title: BROWSER_TAB_REGISTRY_TITLE,
        },
      ],
      registryTargetId: "t-reg",
      registryMap: { alpha: "t-gone" },
    });
    installAutoResponder(socket, daemon.handler);
    const client = new CdpClient(socket);

    const res = await resolveBrowserTabTarget({
      client,
      tabName: "alpha",
      timeoutMs: 5_000,
    });

    expect(res.created).toBe(true);
    expect(res.targetId).not.toBe("t-gone");
    expect(res.registryTargetId).toBe("t-reg");
    expect(daemon.registryMaps.get("t-reg")).toEqual({ alpha: res.targetId });
    expect(daemon.targets.map((t) => t.targetId)).toContain(res.targetId);
    // Exactly one tab creation (the stale mapping was not re-attached).
    const creates = socket
      .sentJson()
      .filter((m) => m.method === "Target.createTarget");
    expect(creates).toHaveLength(1);
    expect(creates[0].params).toEqual({ url: "about:blank" });

    client.close();
  });

  it("different names get different tabs, same name reuses, and actions gate on the tab session/URL", async () => {
    const socket = new FakeSocket();
    const daemon = makeFakeTabDaemon();
    installAutoResponder(socket, daemon.handler);
    const client = new CdpClient(socket);

    const alpha = await resolveBrowserTabTarget({
      client,
      tabName: "alpha",
      timeoutMs: 5_000,
    });
    expect(alpha.created).toBe(true);

    const beforeBeta = socket.sentJson().length;
    const beta = await resolveBrowserTabTarget({
      client,
      tabName: "beta",
      timeoutMs: 5_000,
    });
    expect(beta.created).toBe(true);
    expect(beta.targetId).not.toBe(alpha.targetId);
    expect(beta.registryTargetId).toBe(alpha.registryTargetId);
    const betaSent = socket.sentJson().slice(beforeBeta);
    // Registry is reused: the only create is beta's about:blank tab.
    const betaCreates = betaSent.filter((m) => m.method === "Target.createTarget");
    expect(betaCreates).toHaveLength(1);
    expect(betaCreates[0].params).toEqual({ url: "about:blank" });
    expect(daemon.registryMaps.get(alpha.registryTargetId)).toEqual({
      alpha: alpha.targetId,
      beta: beta.targetId,
    });

    const alphaAgain = await resolveBrowserTabTarget({
      client,
      tabName: "alpha",
      timeoutMs: 5_000,
    });
    expect(alphaAgain.created).toBe(false);
    expect(alphaAgain.targetId).toBe(alpha.targetId);
    expect(alphaAgain.sessionId).toBe(alpha.sessionId);

    // Gate semantics per tab: actions run on alpha's session and the
    // gate sees alpha tab's (post-navigation) current URL.
    const beforeActions = socket.sentJson().length;
    const gateCalls: Array<{ kind: string; url: string }> = [];
    const executed = await executeBrowserActions({
      client,
      sessionId: alphaAgain.sessionId,
      actions: [{ kind: "click", selector: "#btn" }],
      timeoutMs: 5_000,
      currentUrl: "https://alpha.example/start",
      gateCheck: async (action, url) => {
        gateCalls.push({ kind: action.kind, url });
        return { allowed: true, requiresApproval: false, enforce: false, reason: "" };
      },
      refreshCurrentUrlFromPage: true,
    });
    expect(executed.actions).toEqual([{ kind: "click", selector: "#btn", ok: true }]);
    expect(gateCalls).toEqual([{ kind: "click", url: "https://alpha.example/start" }]);
    const actionSent = socket.sentJson().slice(beforeActions);
    expect(actionSent.length).toBeGreaterThan(0);
    for (const frame of actionSent) {
      expect(frame.sessionId).toBe(alpha.sessionId);
    }
    expect(actionSent.map((m) => m.sessionId)).not.toContain(beta.sessionId);

    client.close();
  });

  it("buildBrowserResult adds tab only when supplied (after actions, before receipt keys)", () => {
    const base = {
      url: "https://example.com",
      finalUrl: "https://example.com/",
      title: "Example",
      screenshotPath: "/tmp/shot.png",
      bytes: 123,
      sandboxDisabled: false,
      actions: [{ kind: "click" as const, selector: "#btn", ok: true }],
    };
    expect(Object.keys(buildBrowserResult(base))).toEqual([
      "url",
      "finalUrl",
      "title",
      "screenshotPath",
      "bytes",
      "sandboxDisabled",
      "actions",
    ]);
    const withTab = buildBrowserResult({ ...base, tab: "alpha" });
    expect(Object.keys(withTab)).toEqual([
      "url",
      "finalUrl",
      "title",
      "screenshotPath",
      "bytes",
      "sandboxDisabled",
      "actions",
      "tab",
    ]);
    expect(withTab.tab).toBe("alpha");
    const withTabAndReceipt = buildBrowserResult({
      ...base,
      tab: "alpha",
      receiptPath: "/tmp/r.jsonl",
      receiptHash: "ab".repeat(32),
    });
    expect(Object.keys(withTabAndReceipt)).toEqual([
      "url",
      "finalUrl",
      "title",
      "screenshotPath",
      "bytes",
      "sandboxDisabled",
      "actions",
      "tab",
      "receiptPath",
      "receiptHash",
    ]);
  });

  it("receipt entries carry tab (name or null), the hash covers it, invalid tab names are rejected", async () => {
    const path = join(cwd, "receipts.jsonl");
    const first = await appendBrowserReceipt({
      path,
      url: "https://example.com",
      finalUrl: "https://example.com/",
      tab: "alpha",
      actions: [{ kind: "goto", selector: null, ok: true, gate: "allow" }],
      outcome: "completed",
      exitCode: 0,
      now: new Date("2026-12-07T00:00:00.000Z"),
    });
    expect(first.tab).toBe("alpha");
    expect(verifyBrowserReceipt(first)).toBe(true);
    const { hash, ...firstRest } = first;
    expect(sha256Hex(canonicalizeJcs(firstRest))).toBe(hash);
    expect(readFileSync(path, "utf8")).toContain('"tab":"alpha"');

    const second = await appendBrowserReceipt({
      path,
      url: "https://example.com/blocked",
      finalUrl: null,
      actions: [{ kind: "goto", selector: null, ok: false, gate: "denied" }],
      outcome: "blocked",
      exitCode: 3,
    });
    expect(second.tab).toBeNull();
    expect(second.prevHash).toBe(first.hash);
    expect(verifyBrowserReceipt(second)).toBe(true);
    expect(readFileSync(path, "utf8")).toContain('"tab":null');

    await expect(
      appendBrowserReceipt({
        path,
        url: "https://example.com",
        finalUrl: null,
        tab: "bad name",
        actions: [],
        outcome: "error",
        exitCode: 1,
      }),
    ).rejects.toThrow(/invalid browser tab name/);
  });

  it("gate-denied --tab run records the tab name in its receipt entry; no-tab run records null", async () => {
    process.env.DIRGHA_LOKAHI_MODE = "enforce";
    process.env.DIRGHA_LOKAHI_MANIFEST = join(cwd, "missing-manifest.json");
    process.env.PATH = emptyPathDir;
    delete process.env.TINYBROWSER_BINARY;

    const runOnce = async (argv: string[]) => {
      const out = captureStream(process.stdout);
      const err = captureStream(process.stderr);
      const code = await browserSubcommand.run(argv, { cwd });
      out.restore();
      err.restore();
      return { code, out: out.text(), err: err.text() };
    };

    const tabbedPath = join(cwd, "tabbed.jsonl");
    const tabbed = await runOnce([
      "https://example.com",
      "--tab",
      "alpha",
      "--click",
      "#btn",
      "--receipts",
      tabbedPath,
    ]);
    expect(tabbed.code).toBe(3);
    expect(tabbed.err).toContain("denied by permission gate");
    const tabbedEntries = readFileSync(tabbedPath, "utf8")
      .split("\n")
      .filter((l) => l.trim().length > 0)
      .map((l) => JSON.parse(l) as BrowserReceiptEntry);
    expect(tabbedEntries).toHaveLength(1);
    expect(tabbedEntries[0].tab).toBe("alpha");
    expect(tabbedEntries[0].outcome).toBe("blocked");
    expect(verifyBrowserReceipt(tabbedEntries[0])).toBe(true);

    const plainPath = join(cwd, "plain.jsonl");
    const plain = await runOnce(["https://example.com", "--receipts", plainPath]);
    expect(plain.code).toBe(3);
    const plainEntries = readFileSync(plainPath, "utf8")
      .split("\n")
      .filter((l) => l.trim().length > 0)
      .map((l) => JSON.parse(l) as BrowserReceiptEntry);
    expect(plainEntries).toHaveLength(1);
    expect(plainEntries[0].tab).toBeNull();
    expect(verifyBrowserReceipt(plainEntries[0])).toBe(true);
  });

  describe("slice-6/7 tabs list/close/rename/gc", () => {
    function multiTabDaemon() {
      return makeFakeTabDaemon({
        targets: [
          {
            targetId: "t-reg",
            type: "page",
            url: BROWSER_TAB_REGISTRY_URL,
            title: BROWSER_TAB_REGISTRY_TITLE,
          },
          { targetId: "t-alpha", type: "page", url: "https://example.com/", title: "Example" },
          { targetId: "t-beta", type: "page", url: "https://example.org/", title: "Example Org" },
        ],
        registryTargetId: "t-reg",
        registryMap: { beta: "t-beta", alpha: "t-alpha", ghost: "t-gone" },
      });
    }

    async function runTabs(argv: string[]) {
      const out = captureStream(process.stdout);
      const err = captureStream(process.stderr);
      let code: number;
      try {
        code = await browserSubcommand.run(argv, { cwd });
      } finally {
        out.restore();
        err.restore();
      }
      return { code, out: out.text(), err: err.text() };
    }

    it("parses tabs args (list/close, --json forms, --binary/--timeout) and rejects misuse", () => {
      expect(parseBrowserTabsArgs(["list"])).toMatchObject({ subcommand: "list", json: false });
      expect(parseBrowserTabsArgs(["list", "--json"])).toMatchObject({ subcommand: "list", json: true });
      expect(parseBrowserTabsArgs(["list", "--json=true"])).toMatchObject({ json: true });
      expect(parseBrowserTabsArgs(["close", "alpha", "--json"])).toMatchObject({
        subcommand: "close",
        name: "alpha",
        json: true,
      });
      expect(parseBrowserTabsArgs(["close", "all"])).toMatchObject({ name: "all" });
      expect(parseBrowserTabsArgs(["rename", "alpha", "gamma", "--json"])).toMatchObject({
        subcommand: "rename",
        oldName: "alpha",
        newName: "gamma",
        json: true,
      });
      expect(parseBrowserTabsArgs(["gc"])).toMatchObject({ subcommand: "gc", json: false });
      expect(parseBrowserTabsArgs(["gc", "--json=true"])).toMatchObject({
        subcommand: "gc",
        json: true,
      });
      expect(
        parseBrowserTabsArgs(["list", "--binary", "/x/tinybrowser", "--timeout=5000"]),
      ).toMatchObject({ binary: "/x/tinybrowser", timeoutMs: 5000 });
      expect(parseBrowserTabsArgs(["list", "--help"])).toMatchObject({ help: true, helpTopic: "list" });
      expect(parseBrowserTabsArgs(["close", "--help"])).toMatchObject({ help: true, helpTopic: "close" });
      expect(parseBrowserTabsArgs(["rename", "--help"])).toMatchObject({
        help: true,
        helpTopic: "rename",
      });
      expect(parseBrowserTabsArgs(["gc", "--help"])).toMatchObject({ help: true, helpTopic: "gc" });
      expect(parseBrowserTabsArgs(["--help"])).toMatchObject({ help: true });

      expect(parseBrowserTabsArgs([]).error).toContain("missing subcommand");
      expect(parseBrowserTabsArgs(["bogus"]).error).toContain('unknown subcommand "bogus"');
      expect(parseBrowserTabsArgs(["list", "extra"]).error).toContain("no positional");
      expect(parseBrowserTabsArgs(["close"]).error).toContain("missing <name|all>");
      expect(parseBrowserTabsArgs(["close", "a", "b"]).error).toContain("exactly one");
      expect(parseBrowserTabsArgs(["close", "bad name"]).error).toContain("invalid tab name");
      expect(parseBrowserTabsArgs(["rename"]).error).toContain("missing <old> <new>");
      expect(parseBrowserTabsArgs(["rename", "alpha"]).error).toContain("missing <new>");
      expect(parseBrowserTabsArgs(["rename", "a", "b", "c"]).error).toContain("exactly two");
      expect(parseBrowserTabsArgs(["rename", "bad name", "gamma"]).error).toContain(
        "invalid old tab name",
      );
      expect(parseBrowserTabsArgs(["rename", "alpha", "bad name"]).error).toContain(
        "invalid new tab name",
      );
      // A flag-like token is an unknown option (still a usage error),
      // exactly as for close names starting with '-'.
      expect(parseBrowserTabsArgs(["rename", "-x", "gamma"]).error).toContain("unknown option");
      expect(parseBrowserTabsArgs(["gc", "extra"]).error).toContain("no positional");
      expect(parseBrowserTabsArgs(["list", "--bogus"]).error).toContain("unknown option");
      expect(parseBrowserTabsArgs(["list", "--binary"]).error).toContain("--binary");
      expect(parseBrowserTabsArgs(["list", "--timeout", "0"]).error).toContain("--timeout");
      expect(parseBrowserTabsArgs(["list", "--json=maybe"]).error).toContain("--json");
    });

    it("builds snapshot/unregister expressions, parses snapshots, and joins list entries (stale, sorted, registry excluded)", () => {
      expect(buildTabRegistrySnapshotExpression()).toContain("dirgha-browser-tab:snapshot");
      expect(buildTabRegistryUnregisterExpression(["alpha", "beta"])).toContain(
        "dirgha-browser-tab:unregister",
      );
      expect(buildTabRegistryUnregisterExpression(["alpha"])).toContain('["alpha"]');
      const renameExpr = buildTabRegistryRenameExpression("alpha", "gamma", "t-alpha");
      expect(renameExpr).toContain("dirgha-browser-tab:rename");
      expect(renameExpr).toContain('const oldName = "alpha"');
      expect(renameExpr).toContain('const newName = "gamma"');
      expect(renameExpr).toContain('const targetId = "t-alpha"');

      expect(parseBrowserTabRegistrySnapshot("")).toEqual({});
      expect(parseBrowserTabRegistrySnapshot('{"alpha":"t1","bad":123,"empty":""}')).toEqual({
        alpha: "t1",
      });
      expect(() => parseBrowserTabRegistrySnapshot("not json")).toThrow(/not valid JSON/);
      expect(() => parseBrowserTabRegistrySnapshot('["alpha"]')).toThrow(/not a JSON object/);

      const tabs = buildBrowserTabList({
        registryMap: { beta: "t-beta", alpha: "t-alpha", ghost: "t-gone", reg: "t-reg" },
        registryTargetId: "t-reg",
        targets: [
          { targetId: "t-reg", type: "page", url: BROWSER_TAB_REGISTRY_URL },
          { targetId: "t-alpha", type: "page", url: "https://example.com/", title: "Example" },
          { targetId: "t-beta", type: "browser", url: "https://example.org/" },
        ],
      });
      // Sorted by name; registry self-entry excluded; a non-page target
      // counts as stale (same liveness rule as resolveBrowserTabTarget).
      expect(tabs).toEqual([
        { name: "alpha", targetId: "t-alpha", url: "https://example.com/", title: "Example", stale: false },
        { name: "beta", targetId: "t-beta", url: null, title: null, stale: true },
        { name: "ghost", targetId: "t-gone", url: null, title: null, stale: true },
      ]);
    });

    it("list over FakeSocket reports current url/title and stale entries, creating/closing nothing", async () => {
      const socket = new FakeSocket();
      const daemon = multiTabDaemon();
      installAutoResponder(socket, daemon.handler);
      const client = new CdpClient(socket);

      const result = await listNamedBrowserTabs({ client, timeoutMs: 5_000 });

      expect(result.registryTargetId).toBe("t-reg");
      expect(result.count).toBe(3);
      expect(result.tabs).toEqual([
        { name: "alpha", targetId: "t-alpha", url: "https://example.com/", title: "Example", stale: false },
        { name: "beta", targetId: "t-beta", url: "https://example.org/", title: "Example Org", stale: false },
        { name: "ghost", targetId: "t-gone", url: null, title: null, stale: true },
      ]);
      const sent = socket.sentJson();
      expect(sent.map((m) => m.method)).toEqual([
        "Target.getTargets",
        "Target.attachToTarget",
        "Runtime.evaluate",
      ]);
      expect(String((sent[2].params as Record<string, unknown>).expression)).toContain(
        "dirgha-browser-tab:snapshot",
      );
      expect(sent.map((m) => m.method)).not.toContain("Target.createTarget");
      expect(sent.map((m) => m.method)).not.toContain("Target.closeTarget");
      // --json shape is exactly the list result's tabs+count.
      expect(JSON.parse(JSON.stringify({ tabs: result.tabs, count: result.count }))).toEqual({
        tabs: result.tabs,
        count: 3,
      });

      client.close();
    });

    it("list with no registry target is empty and sends only getTargets (no registry created)", async () => {
      const socket = new FakeSocket();
      const daemon = makeFakeTabDaemon();
      installAutoResponder(socket, daemon.handler);
      const client = new CdpClient(socket);

      const result = await listNamedBrowserTabs({ client, timeoutMs: 5_000 });

      expect(result).toEqual({ tabs: [], count: 0, registryTargetId: null });
      expect(socket.sentJson().map((m) => m.method)).toEqual(["Target.getTargets"]);
      expect(daemon.targets).toEqual([]);

      client.close();
    });

    it("close <name> gates on the tab info, then closeTarget + unregister (registry persists)", async () => {
      const socket = new FakeSocket();
      const daemon = multiTabDaemon();
      installAutoResponder(socket, daemon.handler);
      const client = new CdpClient(socket);
      const gateTabs: unknown[] = [];

      const result = await closeNamedBrowserTabs({
        client,
        targetName: "alpha",
        timeoutMs: 5_000,
        gateCheck: async (tab) => {
          gateTabs.push(tab);
          return { allowed: true, requiresApproval: false, enforce: false, reason: "" };
        },
      });

      expect(gateTabs).toEqual([
        { name: "alpha", targetId: "t-alpha", url: "https://example.com/", title: "Example", stale: false },
      ]);
      expect(result.closed).toEqual([{ name: "alpha", targetId: "t-alpha", stale: false }]);
      expect(result.count).toBe(1);
      const sent = socket.sentJson();
      expect(sent.map((m) => m.method)).toEqual([
        "Target.getTargets",
        "Target.attachToTarget", // registry (snapshot read)
        "Runtime.evaluate", // snapshot
        "Target.closeTarget", // alpha
        "Runtime.evaluate", // unregister alpha
      ]);
      expect(sent[3].params).toEqual({ targetId: "t-alpha" });
      expect(sent[3]).not.toHaveProperty("sessionId");
      expect(String((sent[4].params as Record<string, unknown>).expression)).toContain(
        "dirgha-browser-tab:unregister",
      );
      expect(String((sent[4].params as Record<string, unknown>).expression)).toContain('["alpha"]');
      expect(daemon.targets.map((t) => t.targetId)).toEqual(["t-reg", "t-beta"]);
      expect(daemon.registryMaps.get("t-reg")).toEqual({ beta: "t-beta", ghost: "t-gone" });

      client.close();
    });

    it("close unknown name throws BrowserTabNotFoundError and sends no close/unregister frames", async () => {
      const socket = new FakeSocket();
      const daemon = multiTabDaemon();
      installAutoResponder(socket, daemon.handler);
      const client = new CdpClient(socket);

      await expect(
        closeNamedBrowserTabs({ client, targetName: "missing", timeoutMs: 5_000 }),
      ).rejects.toBeInstanceOf(BrowserTabNotFoundError);
      const sent = socket.sentJson();
      expect(sent.map((m) => m.method)).not.toContain("Target.closeTarget");
      for (const frame of sent) {
        const expr = String(((frame.params ?? {}) as Record<string, unknown>).expression ?? "");
        expect(expr).not.toContain("dirgha-browser-tab:unregister");
      }
      expect(daemon.registryMaps.get("t-reg")).toEqual({
        beta: "t-beta",
        alpha: "t-alpha",
        ghost: "t-gone",
      });

      client.close();
    });

    it("close of a stale registration only unregisters it (no closeTarget frame)", async () => {
      const socket = new FakeSocket();
      const daemon = multiTabDaemon();
      installAutoResponder(socket, daemon.handler);
      const client = new CdpClient(socket);

      const result = await closeNamedBrowserTabs({
        client,
        targetName: "ghost",
        timeoutMs: 5_000,
      });

      expect(result.closed).toEqual([{ name: "ghost", targetId: "t-gone", stale: true }]);
      expect(socket.sentJson().map((m) => m.method)).not.toContain("Target.closeTarget");
      expect(daemon.registryMaps.get("t-reg")).toEqual({ beta: "t-beta", alpha: "t-alpha" });

      client.close();
    });

    it("close all closes every live named tab, unregisters stale ones, and keeps the registry target", async () => {
      const socket = new FakeSocket();
      const daemon = multiTabDaemon();
      installAutoResponder(socket, daemon.handler);
      const client = new CdpClient(socket);

      const result = await closeNamedBrowserTabs({
        client,
        targetName: "all",
        timeoutMs: 5_000,
      });

      expect(result.closed).toEqual([
        { name: "alpha", targetId: "t-alpha", stale: false },
        { name: "beta", targetId: "t-beta", stale: false },
        { name: "ghost", targetId: "t-gone", stale: true },
      ]);
      expect(result.count).toBe(3);
      const closes = socket.sentJson().filter((m) => m.method === "Target.closeTarget");
      expect(closes.map((m) => (m.params as Record<string, unknown>).targetId)).toEqual([
        "t-alpha",
        "t-beta",
      ]);
      // Registry target persists, empty.
      expect(daemon.targets.map((t) => t.targetId)).toEqual(["t-reg"]);
      expect(daemon.registryMaps.get("t-reg")).toEqual({});

      client.close();
    });

    it("gate-enforce (requiresApproval) blocks close before any close/unregister frame; advisory proceeds with a note", async () => {
      // Enforce: blocked, nothing closed or unregistered.
      const socketEnforce = new FakeSocket();
      const daemonEnforce = multiTabDaemon();
      installAutoResponder(socketEnforce, daemonEnforce.handler);
      const clientEnforce = new CdpClient(socketEnforce);
      await expect(
        closeNamedBrowserTabs({
          client: clientEnforce,
          targetName: "alpha",
          timeoutMs: 5_000,
          gateCheck: async () => ({
            allowed: true,
            requiresApproval: true,
            enforce: true,
            reason: "escalate (test)",
          }),
        }),
      ).rejects.toBeInstanceOf(BrowserTabGateDeniedError);
      const enforceSent = socketEnforce.sentJson();
      expect(enforceSent.map((m) => m.method)).not.toContain("Target.closeTarget");
      for (const frame of enforceSent) {
        const expr = String(((frame.params ?? {}) as Record<string, unknown>).expression ?? "");
        expect(expr).not.toContain("dirgha-browser-tab:unregister");
      }
      expect(daemonEnforce.targets.map((t) => t.targetId)).toContain("t-alpha");
      expect(daemonEnforce.registryMaps.get("t-reg")).toEqual({
        beta: "t-beta",
        alpha: "t-alpha",
        ghost: "t-gone",
      });
      clientEnforce.close();

      // Advisory: proceeds, note surfaced.
      const socketAdvisory = new FakeSocket();
      const daemonAdvisory = multiTabDaemon();
      installAutoResponder(socketAdvisory, daemonAdvisory.handler);
      const clientAdvisory = new CdpClient(socketAdvisory);
      const notes: string[] = [];
      const result = await closeNamedBrowserTabs({
        client: clientAdvisory,
        targetName: "alpha",
        timeoutMs: 5_000,
        gateCheck: async () => ({
          allowed: true,
          requiresApproval: true,
          enforce: false,
          reason: "escalate (test)",
        }),
        onAdvisoryNote: (msg) => notes.push(msg),
      });
      expect(result.closed).toEqual([{ name: "alpha", targetId: "t-alpha", stale: false }]);
      expect(notes.join("")).toContain("close-tab");
      expect(notes.join("")).toContain('"alpha"');
      expect(notes.join("")).toContain("would require approval");
      clientAdvisory.close();
    });

    it("rename gates on the old tab, then ONE registry evaluate rewrites the key (same targetId; no create/closeTarget frames)", async () => {
      const socket = new FakeSocket();
      const daemon = multiTabDaemon();
      installAutoResponder(socket, daemon.handler);
      const client = new CdpClient(socket);
      const gateCalls: Array<{ tab: unknown; newName: string }> = [];

      const result = await renameNamedBrowserTab({
        client,
        oldName: "alpha",
        newName: "gamma",
        timeoutMs: 5_000,
        gateCheck: async (tab, newName) => {
          gateCalls.push({ tab, newName });
          return { allowed: true, requiresApproval: false, enforce: false, reason: "" };
        },
      });

      expect(gateCalls).toEqual([
        {
          tab: { name: "alpha", targetId: "t-alpha", url: "https://example.com/", title: "Example", stale: false },
          newName: "gamma",
        },
      ]);
      expect(result.renamed).toEqual({
        oldName: "alpha",
        newName: "gamma",
        targetId: "t-alpha",
        stale: false,
      });
      expect(result.registryTargetId).toBe("t-reg");
      const sent = socket.sentJson();
      expect(sent.map((m) => m.method)).toEqual([
        "Target.getTargets",
        "Target.attachToTarget", // registry (snapshot read)
        "Runtime.evaluate", // snapshot
        "Runtime.evaluate", // rename (the only mutation frame)
      ]);
      expect(sent.map((m) => m.method)).not.toContain("Target.createTarget");
      expect(sent.map((m) => m.method)).not.toContain("Target.closeTarget");
      const renameExpr = String((sent[3].params as Record<string, unknown>).expression);
      expect(renameExpr).toContain("dirgha-browser-tab:rename");
      expect(renameExpr).toContain('"gamma"');
      expect(renameExpr).toContain('"t-alpha"');
      // targetId preserved, tab target untouched, key rewritten.
      expect(daemon.targets.map((t) => t.targetId)).toEqual(["t-reg", "t-alpha", "t-beta"]);
      expect(daemon.registryMaps.get("t-reg")).toEqual({ beta: "t-beta", gamma: "t-alpha", ghost: "t-gone" });
      // --json shape is exactly the renamed record.
      expect(JSON.parse(JSON.stringify(result.renamed))).toEqual({
        oldName: "alpha",
        newName: "gamma",
        targetId: "t-alpha",
        stale: false,
      });

      client.close();
    });

    it("rename to an existing name (or to itself) refuses with nothing changed and no mutation frames", async () => {
      const socket = new FakeSocket();
      const daemon = multiTabDaemon();
      installAutoResponder(socket, daemon.handler);
      const client = new CdpClient(socket);

      await expect(
        renameNamedBrowserTab({ client, oldName: "alpha", newName: "beta", timeoutMs: 5_000 }),
      ).rejects.toBeInstanceOf(BrowserTabRenameTargetExistsError);
      await expect(
        renameNamedBrowserTab({ client, oldName: "alpha", newName: "alpha", timeoutMs: 5_000 }),
      ).rejects.toBeInstanceOf(BrowserTabRenameTargetExistsError);

      const sent = socket.sentJson();
      expect(sent.map((m) => m.method)).not.toContain("Target.createTarget");
      expect(sent.map((m) => m.method)).not.toContain("Target.closeTarget");
      for (const frame of sent) {
        const expr = String(((frame.params ?? {}) as Record<string, unknown>).expression ?? "");
        expect(expr).not.toContain("dirgha-browser-tab:rename");
        expect(expr).not.toContain("dirgha-browser-tab:unregister");
        expect(expr).not.toContain("dirgha-browser-tab:register");
      }
      expect(daemon.registryMaps.get("t-reg")).toEqual({
        beta: "t-beta",
        alpha: "t-alpha",
        ghost: "t-gone",
      });

      client.close();
    });

    it("rename of an absent name throws BrowserTabNotFoundError and sends no mutation frames", async () => {
      const socket = new FakeSocket();
      const daemon = multiTabDaemon();
      installAutoResponder(socket, daemon.handler);
      const client = new CdpClient(socket);

      await expect(
        renameNamedBrowserTab({ client, oldName: "missing", newName: "gamma", timeoutMs: 5_000 }),
      ).rejects.toBeInstanceOf(BrowserTabNotFoundError);
      const sent = socket.sentJson();
      expect(sent.map((m) => m.method)).not.toContain("Target.createTarget");
      expect(sent.map((m) => m.method)).not.toContain("Target.closeTarget");
      for (const frame of sent) {
        const expr = String(((frame.params ?? {}) as Record<string, unknown>).expression ?? "");
        expect(expr).not.toContain("dirgha-browser-tab:rename");
      }
      expect(daemon.registryMaps.get("t-reg")).toEqual({
        beta: "t-beta",
        alpha: "t-alpha",
        ghost: "t-gone",
      });

      client.close();
    });

    it("rename of a stale registration is allowed and flagged stale (same dead targetId)", async () => {
      const socket = new FakeSocket();
      const daemon = multiTabDaemon();
      installAutoResponder(socket, daemon.handler);
      const client = new CdpClient(socket);

      const result = await renameNamedBrowserTab({
        client,
        oldName: "ghost",
        newName: "phantom",
        timeoutMs: 5_000,
      });

      expect(result.renamed).toEqual({
        oldName: "ghost",
        newName: "phantom",
        targetId: "t-gone",
        stale: true,
      });
      expect(socket.sentJson().map((m) => m.method)).not.toContain("Target.closeTarget");
      expect(socket.sentJson().map((m) => m.method)).not.toContain("Target.createTarget");
      expect(daemon.registryMaps.get("t-reg")).toEqual({
        beta: "t-beta",
        alpha: "t-alpha",
        phantom: "t-gone",
      });
      expect(daemon.targets.map((t) => t.targetId)).toEqual(["t-reg", "t-alpha", "t-beta"]);

      client.close();
    });

    it("gate-enforce (requiresApproval) blocks rename before any mutation frame; advisory proceeds with a note", async () => {
      // Enforce: blocked, registry untouched, zero mutation frames.
      const socketEnforce = new FakeSocket();
      const daemonEnforce = multiTabDaemon();
      installAutoResponder(socketEnforce, daemonEnforce.handler);
      const clientEnforce = new CdpClient(socketEnforce);
      await expect(
        renameNamedBrowserTab({
          client: clientEnforce,
          oldName: "alpha",
          newName: "gamma",
          timeoutMs: 5_000,
          gateCheck: async () => ({
            allowed: true,
            requiresApproval: true,
            enforce: true,
            reason: "escalate (test)",
          }),
        }),
      ).rejects.toBeInstanceOf(BrowserTabGateDeniedError);
      const enforceSent = socketEnforce.sentJson();
      expect(enforceSent.map((m) => m.method)).toEqual([
        "Target.getTargets",
        "Target.attachToTarget",
        "Runtime.evaluate", // snapshot only — no rename frame after it
      ]);
      for (const frame of enforceSent) {
        const expr = String(((frame.params ?? {}) as Record<string, unknown>).expression ?? "");
        expect(expr).not.toContain("dirgha-browser-tab:rename");
      }
      expect(daemonEnforce.registryMaps.get("t-reg")).toEqual({
        beta: "t-beta",
        alpha: "t-alpha",
        ghost: "t-gone",
      });
      clientEnforce.close();

      // Advisory: proceeds, note surfaced.
      const socketAdvisory = new FakeSocket();
      const daemonAdvisory = multiTabDaemon();
      installAutoResponder(socketAdvisory, daemonAdvisory.handler);
      const clientAdvisory = new CdpClient(socketAdvisory);
      const notes: string[] = [];
      const result = await renameNamedBrowserTab({
        client: clientAdvisory,
        oldName: "alpha",
        newName: "gamma",
        timeoutMs: 5_000,
        gateCheck: async () => ({
          allowed: true,
          requiresApproval: true,
          enforce: false,
          reason: "escalate (test)",
        }),
        onAdvisoryNote: (msg) => notes.push(msg),
      });
      expect(result.renamed).toEqual({
        oldName: "alpha",
        newName: "gamma",
        targetId: "t-alpha",
        stale: false,
      });
      expect(notes.join("")).toContain("rename-tab");
      expect(notes.join("")).toContain('"alpha"');
      expect(notes.join("")).toContain("would require approval");
      clientAdvisory.close();
    });

    it("gc removes stale entries only (one unregister frame; live tabs/targets untouched)", async () => {
      const socket = new FakeSocket();
      const daemon = multiTabDaemon();
      installAutoResponder(socket, daemon.handler);
      const client = new CdpClient(socket);

      const result = await gcNamedBrowserTabs({ client, timeoutMs: 5_000 });

      expect(result.removed).toEqual([{ name: "ghost", targetId: "t-gone", stale: true }]);
      expect(result.count).toBe(1);
      expect(result.registryTargetId).toBe("t-reg");
      const sent = socket.sentJson();
      expect(sent.map((m) => m.method)).toEqual([
        "Target.getTargets",
        "Target.attachToTarget",
        "Runtime.evaluate", // snapshot
        "Runtime.evaluate", // unregister stale
      ]);
      expect(sent.map((m) => m.method)).not.toContain("Target.closeTarget");
      expect(sent.map((m) => m.method)).not.toContain("Target.createTarget");
      const unregisterExpr = String((sent[3].params as Record<string, unknown>).expression);
      expect(unregisterExpr).toContain("dirgha-browser-tab:unregister");
      expect(unregisterExpr).toContain('["ghost"]');
      // Live entries and live targets untouched.
      expect(daemon.registryMaps.get("t-reg")).toEqual({ beta: "t-beta", alpha: "t-alpha" });
      expect(daemon.targets.map((t) => t.targetId)).toEqual(["t-reg", "t-alpha", "t-beta"]);
      // --json shape is exactly removed+count.
      expect(JSON.parse(JSON.stringify({ removed: result.removed, count: result.count }))).toEqual({
        removed: [{ name: "ghost", targetId: "t-gone", stale: true }],
        count: 1,
      });

      client.close();
    });

    it("gc with nothing stale removes nothing and sends no unregister frame", async () => {
      const socket = new FakeSocket();
      const daemon = makeFakeTabDaemon({
        targets: [
          {
            targetId: "t-reg",
            type: "page",
            url: BROWSER_TAB_REGISTRY_URL,
            title: BROWSER_TAB_REGISTRY_TITLE,
          },
          { targetId: "t-alpha", type: "page", url: "https://example.com/", title: "Example" },
        ],
        registryTargetId: "t-reg",
        registryMap: { alpha: "t-alpha" },
      });
      installAutoResponder(socket, daemon.handler);
      const client = new CdpClient(socket);

      const result = await gcNamedBrowserTabs({ client, timeoutMs: 5_000 });

      expect(result).toEqual({ removed: [], count: 0, registryTargetId: "t-reg" });
      const sent = socket.sentJson();
      expect(sent.map((m) => m.method)).toEqual([
        "Target.getTargets",
        "Target.attachToTarget",
        "Runtime.evaluate",
      ]);
      for (const frame of sent) {
        const expr = String(((frame.params ?? {}) as Record<string, unknown>).expression ?? "");
        expect(expr).not.toContain("dirgha-browser-tab:unregister");
      }
      expect(daemon.registryMaps.get("t-reg")).toEqual({ alpha: "t-alpha" });
      expect(daemon.targets.map((t) => t.targetId)).toEqual(["t-reg", "t-alpha"]);

      client.close();
    });

    it("gc with no registry target collects nothing and sends only getTargets (no registry created)", async () => {
      const socket = new FakeSocket();
      const daemon = makeFakeTabDaemon();
      installAutoResponder(socket, daemon.handler);
      const client = new CdpClient(socket);

      const result = await gcNamedBrowserTabs({ client, timeoutMs: 5_000 });

      expect(result).toEqual({ removed: [], count: 0, registryTargetId: null });
      expect(socket.sentJson().map((m) => m.method)).toEqual(["Target.getTargets"]);
      expect(daemon.targets).toEqual([]);

      client.close();
    });

    it("--help at tabs/list/close level exits 0 with garbage binary and empty PATH (no daemon contact, no files)", async () => {
      process.env.TINYBROWSER_BINARY = join(cwd, "definitely-not-tinybrowser.exe");
      process.env.PATH = emptyPathDir;

      const group = await runTabs(["tabs", "--help"]);
      expect(group.code).toBe(0);
      expect(group.out).toContain("dirgha browser tabs list");
      expect(group.out).toContain("close <name|all>");
      expect(group.out).toContain("rename <old> <new>");
      expect(group.out).toContain("tabs gc");
      expect(group.err).toBe("");

      const list = await runTabs(["tabs", "list", "--help"]);
      expect(list.code).toBe(0);
      expect(list.out).toContain("usage: dirgha browser tabs list");
      expect(list.out).toContain("{tabs:[{name,targetId,url,title,stale}],count}");
      expect(list.err).toBe("");

      const close = await runTabs(["tabs", "close", "--help"]);
      expect(close.code).toBe(0);
      expect(close.out).toContain("usage: dirgha browser tabs close <name|all>");
      expect(close.out).toContain("approval requirement blocks");
      expect(close.err).toBe("");

      const rename = await runTabs(["tabs", "rename", "--help"]);
      expect(rename.code).toBe(0);
      expect(rename.out).toContain("usage: dirgha browser tabs rename <old> <new>");
      expect(rename.out).toContain("{oldName,newName,targetId,stale}");
      expect(rename.out).toContain("rename-tab");
      expect(rename.err).toBe("");

      const gc = await runTabs(["tabs", "gc", "--help"]);
      expect(gc.code).toBe(0);
      expect(gc.out).toContain("usage: dirgha browser tabs gc");
      expect(gc.out).toContain("{removed:[{name,targetId,stale}],count}");
      expect(gc.err).toBe("");

      const main = await runTabs(["--help"]);
      expect(main.code).toBe(0);
      expect(main.out).toContain("browser tabs list|close");
      expect(main.out).toContain("list|close|rename|gc");

      expect(readdirSync(cwd)).toEqual([]);
    });

    it("usage errors exit 2 on stderr (missing/unknown subcommand, extra/missing/malformed, unknown option)", async () => {
      const cases: Array<{ argv: string[]; needle: string }> = [
        { argv: ["tabs"], needle: "missing subcommand" },
        { argv: ["tabs", "bogus"], needle: 'unknown subcommand "bogus"' },
        { argv: ["tabs", "list", "extra"], needle: "no positional" },
        { argv: ["tabs", "close"], needle: "missing <name|all>" },
        { argv: ["tabs", "close", "a", "b"], needle: "exactly one" },
        { argv: ["tabs", "close", "bad name"], needle: "invalid tab name" },
        { argv: ["tabs", "rename"], needle: "missing <old> <new>" },
        { argv: ["tabs", "rename", "alpha"], needle: "missing <new>" },
        { argv: ["tabs", "rename", "a", "b", "c"], needle: "exactly two" },
        { argv: ["tabs", "rename", "bad name", "gamma"], needle: "invalid old tab name" },
        { argv: ["tabs", "rename", "alpha", "bad name"], needle: "invalid new tab name" },
        { argv: ["tabs", "gc", "extra"], needle: "no positional" },
        { argv: ["tabs", "list", "--bogus"], needle: "unknown option" },
      ];
      for (const c of cases) {
        const run = await runTabs(c.argv);
        expect(run.code).toBe(2);
        expect(run.out).toBe("");
        expect(run.err).toContain(c.needle);
        expect(run.err).toContain("usage: dirgha browser tabs");
      }
      expect(readdirSync(cwd)).toEqual([]);
    });

    it("absent binary is a daemon failure exit 1 for list and close (not usage 2), no stdout", async () => {
      process.env.TINYBROWSER_BINARY = join(cwd, "definitely-not-tinybrowser.exe");
      process.env.PATH = emptyPathDir;

      const list = await runTabs(["tabs", "list", "--json"]);
      expect(list.code).toBe(1);
      expect(list.out).toBe("");
      expect(list.err).toContain("tinybrowser not found");
      expect(list.err).toContain("never downloads");

      const close = await runTabs(["tabs", "close", "alpha", "--json"]);
      expect(close.code).toBe(1);
      expect(close.out).toBe("");
      expect(close.err).toContain("tinybrowser not found");

      const rename = await runTabs(["tabs", "rename", "alpha", "gamma", "--json"]);
      expect(rename.code).toBe(1);
      expect(rename.out).toBe("");
      expect(rename.err).toContain("tinybrowser not found");

      const gc = await runTabs(["tabs", "gc", "--json"]);
      expect(gc.code).toBe(1);
      expect(gc.out).toBe("");
      expect(gc.err).toContain("tinybrowser not found");
      expect(readdirSync(cwd)).toEqual([]);
    });
  });
});
