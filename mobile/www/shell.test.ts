// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DeepLinkAppAdapter } from "./adapters";
import {
  createMemoryQueueStorage,
  OUTBOUND_QUEUE_STORAGE_KEY,
  type OutboundConnectivity,
  type OutboundQueueScheduler,
  type OutboundTransport,
} from "./offline-queue";
import { createMobileShell, type MobileShellOptions } from "./shell";
import type { ClipboardLike, ShareNavigatorLike } from "./share-sheet";

interface ManualConnectivity extends OutboundConnectivity {
  setOnline(online: boolean): void;
}

function manualConnectivity(initial: boolean): ManualConnectivity {
  let online = initial;
  const listeners = new Set<(online: boolean) => void>();
  return {
    isOnline: () => online,
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    setOnline(next) {
      if (online === next) return;
      online = next;
      for (const listener of [...listeners]) listener(online);
    },
  };
}

interface ManualTimer {
  handler: () => void;
  ms: number;
  cleared: boolean;
}

function manualScheduler(): OutboundQueueScheduler & { timers: ManualTimer[] } {
  const timers: ManualTimer[] = [];
  return {
    timers,
    setTimeout(handler, ms) {
      const timer: ManualTimer = { handler, ms, cleared: false };
      timers.push(timer);
      return timer;
    },
    clearTimeout(handle) {
      (handle as ManualTimer).cleared = true;
    },
  };
}

function fakeNow(start = 1_000_000): { now: () => number; advance(ms: number): void } {
  let value = start;
  return {
    now: () => value,
    advance(ms: number) {
      value += ms;
    },
  };
}

function flush(times = 8): Promise<void> {
  let chain = Promise.resolve();
  for (let i = 0; i < times; i += 1) chain = chain.then(() => undefined);
  return chain;
}

interface TestAdapter extends DeepLinkAppAdapter {
  emit(url: string): void;
}

function fakeAdapter(
  launch: string | null | Promise<string | null> = null,
): TestAdapter {
  const listeners = new Set<(url: string) => void>();
  return {
    getLaunchUrl: async () => launch,
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    emit(url) {
      for (const listener of [...listeners]) listener(url);
    },
  };
}

function successTransport(): {
  send: ReturnType<typeof vi.fn<OutboundTransport["send"]>>;
  transport: OutboundTransport;
} {
  const send = vi.fn<OutboundTransport["send"]>(async () => ({ status: 202 }));
  return { send, transport: { send } };
}

function findButton(root: ParentNode, label: string): HTMLButtonElement {
  const button = [...root.querySelectorAll("button")].find(
    (candidate) => candidate.textContent?.trim() === label,
  );
  if (!(button instanceof HTMLButtonElement)) {
    throw new Error(`button not found: ${label}`);
  }
  return button;
}

function baseOptions(
  overrides: Partial<MobileShellOptions> = {},
): MobileShellOptions {
  return {
    adapter: fakeAdapter(),
    transport: successTransport().transport,
    storage: createMemoryQueueStorage(),
    connectivity: manualConnectivity(true),
    ...overrides,
  };
}

const roots: HTMLElement[] = [];

function mount(options: MobileShellOptions) {
  const root = document.createElement("div");
  document.body.appendChild(root);
  roots.push(root);
  const shell = createMobileShell(root, options);
  return { root, shell };
}

afterEach(() => {
  while (roots.length > 0) roots.pop()?.remove();
  localStorage.clear();
});

describe("mobile shell deep-link wiring", () => {
  it("defers a cold-start launch link until started, routes it once and dedupes repeats", async () => {
    let resolveLaunch!: (url: string | null) => void;
    const launch = new Promise<string | null>((resolve) => {
      resolveLaunch = resolve;
    });
    const adapter = fakeAdapter(launch);
    const getSession = vi.fn((id: string) => ({
      title: `Session ${id}`,
      summary: "Cold start summary",
    }));
    const { root, shell } = mount(
      baseOptions({ adapter, getSession }),
    );

    const starting = shell.start();
    // The launch URL is still in flight; the shell has not navigated yet.
    expect(root.querySelector('[aria-label="Session view"]')).toBeNull();
    resolveLaunch("dirgha://session/cold");
    await starting;

    expect(root.querySelector(".m4-session-title")?.textContent).toBe("Session cold");
    expect(root.querySelector(".m4-session-id")?.textContent).toContain("cold");
    expect(getSession).toHaveBeenCalledTimes(1);
    expect(shell.getView()).toEqual({
      kind: "session",
      id: "cold",
      title: "Session cold",
      summary: "Cold start summary",
    });

    // A duplicate delivery after launch must not navigate again.
    adapter.emit("dirgha://session/cold");
    expect(getSession).toHaveBeenCalledTimes(1);
    shell.stop();
  });

  it("routes warm resume links to session and artifact views", async () => {
    const adapter = fakeAdapter(null);
    const getArtifact = vi.fn((link: { path: string }) => ({
      name: link.path.split("/").pop(),
      summary: "Warm artifact",
    }));
    const { root, shell } = mount(baseOptions({ adapter, getArtifact }));
    await shell.start();

    adapter.emit("dirgha://file/docs/a.md?workspace=ws1");
    expect(root.querySelector(".m4-artifact-name")?.textContent).toBe("a.md");
    const meta = root.querySelector(".m4-artifact-meta")?.textContent ?? "";
    expect(meta).toContain("docs/a.md");
    expect(meta).toContain("Workspace: ws1");
    expect(root.querySelector(".m4-artifact-summary")?.textContent).toBe("Warm artifact");
    expect(getArtifact).toHaveBeenCalledTimes(1);

    // Same file path with encoded characters is the same target.
    adapter.emit("dirgha://file/docs/%61.md?workspace=ws1");
    expect(getArtifact).toHaveBeenCalledTimes(1);

    adapter.emit("dirgha://session/warm");
    expect(root.querySelector(".m4-session-title")?.textContent).toBe(
      "Dirgha session warm",
    );
    shell.stop();
  });

  it("shows an honest accessible Link not recognized view without echoing the raw link", async () => {
    const adapter = fakeAdapter("dirgha://file/../secret.txt?workspace=ws");
    const { root, shell } = mount(baseOptions({ adapter }));
    await shell.start();

    const alert = root.querySelector(".m4-link-host [role='alert']");
    expect(alert).not.toBeNull();
    expect(alert?.getAttribute("aria-live")).toBe("assertive");
    expect(alert?.textContent).toContain("Link not recognized");
    expect(alert?.textContent).toContain("The link path is not allowed.");
    expect(root.textContent).not.toContain("secret.txt");
    expect(shell.getView()).toBeNull();

    const dismiss = alert?.querySelector("button");
    expect(dismiss?.getAttribute("aria-label")).toBe("Dismiss unrecognized link message");
    dismiss?.click();
    expect(root.querySelector(".m4-link-host")?.childNodes.length).toBe(0);

    adapter.emit("https://dirgha.ai/session/not-a-dirgha-link");
    expect(root.querySelector(".m4-link-host [role='alert']")?.textContent).toContain(
      "Only Dirgha links can be opened.",
    );
    shell.stop();
  });
});

describe("mobile shell share wiring", () => {
  it("shares a redacted session payload through Web Share from the session view", async () => {
    const share = vi.fn(
      async (_data: { title?: string; text?: string; url?: string }) => {},
    );
    const writeText = vi.fn(async (_text: string) => {});
    const navigatorLike: ShareNavigatorLike = { share };
    const clipboard: ClipboardLike = { writeText };
    const { root, shell } = mount(
      baseOptions({ navigator: navigatorLike, clipboard }),
    );
    await shell.start();

    shell.showSession({
      kind: "session",
      id: "sess_1",
      title: "Fix auth token=abc123secret",
      summary:
        "Token ghp_abcdefghijklmnopqrstuvwxyz0123456789 and api_key=topsecret",
      url: "https://dirgha.ai/app/session/sess_1?token=leak&tab=diff#frag",
    });
    const button = findButton(root, "Share session");
    expect(button.disabled).toBe(false);
    button.click();
    await flush();

    expect(share).toHaveBeenCalledTimes(1);
    const data = share.mock.calls[0]?.[0];
    expect(data?.title ?? "").not.toContain("abc123secret");
    expect(data?.text ?? "").not.toContain("ghp_abcdefghijklmnopqrstuvwxyz");
    expect(data?.text ?? "").not.toContain("topsecret");
    expect(data?.url).toBe("https://dirgha.ai/app/session/sess_1?tab=diff");
    expect(writeText).not.toHaveBeenCalled();
    expect(root.querySelector(".m4-share-status")?.textContent).toBe("Shared.");
    shell.stop();
  });

  it("omits artifact content unless the checkbox is chosen and still redacts when included", async () => {
    const share = vi.fn(
      async (_data: { title?: string; text?: string; url?: string }) => {},
    );
    const { root, shell } = mount(
      baseOptions({ navigator: { share }, clipboard: null }),
    );
    await shell.start();

    shell.showArtifact({
      kind: "artifact",
      name: "report.md",
      path: "docs/report.md",
      workspaceId: "ws1",
      summary: "Quarterly summary",
      content: "FILE BODY token=topsecret123",
      url: "https://dirgha.ai/a?token=leak",
    });
    const checkbox = root.querySelector(
      ".m4-artifact-include-input",
    ) as HTMLInputElement;
    expect(checkbox.checked).toBe(false);

    findButton(root, "Share artifact").click();
    await flush();
    expect(share).toHaveBeenCalledTimes(1);
    const first = share.mock.calls[0]?.[0];
    expect(first?.text ?? "").not.toContain("FILE BODY");
    expect(first?.url).toBe("https://dirgha.ai/a");

    checkbox.checked = true;
    checkbox.dispatchEvent(new Event("change"));
    findButton(root, "Share artifact").click();
    await flush();
    expect(share).toHaveBeenCalledTimes(2);
    const second = share.mock.calls[1]?.[0];
    expect(second?.text ?? "").toContain("FILE BODY");
    expect(second?.text ?? "").not.toContain("topsecret123");
    shell.stop();
  });

  it("treats cancelling the share sheet as a no-op and probes clipboard fallback", async () => {
    const abort = new Error("Share cancelled");
    abort.name = "AbortError";
    const share = vi.fn(async () => {
      throw abort;
    });
    const writeText = vi.fn(async (_text: string) => {});
    const { root, shell } = mount(
      baseOptions({
        navigator: { share },
        clipboard: { writeText },
      }),
    );
    await shell.start();
    shell.showSession({ kind: "session", id: "s1" });
    findButton(root, "Share session").click();
    await flush();

    expect(writeText).not.toHaveBeenCalled();
    expect(root.querySelector(".m4-share-status")?.textContent).toBe("");
    const error = root.querySelector(".m4-share-error") as HTMLElement;
    expect(error.hidden).toBe(true);
    shell.stop();

    const clipboardOnly = mount(
      baseOptions({ navigator: {}, clipboard: { writeText } }),
    );
    await clipboardOnly.shell.start();
    clipboardOnly.shell.showSession({ kind: "session", id: "s2" });
    findButton(clipboardOnly.root, "Share session").click();
    await flush();
    expect(writeText).toHaveBeenCalledTimes(1);
    expect(clipboardOnly.root.querySelector(".m4-share-status")?.textContent).toBe(
      "Copied to clipboard.",
    );
    clipboardOnly.shell.stop();

    const unavailable = mount(
      baseOptions({ navigator: {}, clipboard: null }),
    );
    await unavailable.shell.start();
    unavailable.shell.showSession({ kind: "session", id: "s3" });
    const disabled = findButton(unavailable.root, "Share session");
    expect(disabled.disabled).toBe(true);
    const hintId = disabled.getAttribute("aria-describedby");
    expect(hintId).toBeTruthy();
    expect(unavailable.root.querySelector(`#${hintId}`)?.textContent).toMatch(
      /not available/i,
    );
    unavailable.shell.stop();
  });
});

describe("mobile shell offline composer wiring", () => {
  it("queues offline, reconnects on online, and delivers the message exactly once", async () => {
    const connectivity = manualConnectivity(false);
    const { send, transport } = successTransport();
    const storage = createMemoryQueueStorage();
    const { root, shell } = mount(
      baseOptions({
        transport,
        storage,
        connectivity,
        createId: () => "offline-1",
      }),
    );
    await shell.start();
    shell.showSession({ kind: "session", id: "sess_1" });

    const input = root.querySelector(".m4-composer-input") as HTMLTextAreaElement;
    const queueButton = root.querySelector(
      ".m4-composer-send",
    ) as HTMLButtonElement;
    expect(queueButton.textContent).toBe("Queue message");
    input.value = "hello while offline";
    queueButton.click();
    await flush();

    expect(send).not.toHaveBeenCalled();
    expect(input.value).toBe("");
    const queueText = () => root.querySelector(".m4-outbound-host")?.textContent ?? "";
    expect(queueText()).toContain("hello while offline");
    expect(root.querySelector(".m4-outbound-summary")?.textContent).toContain("1 waiting");
    expect(root.querySelector(".m4-outbound-summary")?.textContent).toContain("offline");
    expect(storage.getItem(OUTBOUND_QUEUE_STORAGE_KEY)).toContain("hello while offline");

    connectivity.setOnline(true);
    await flush();

    expect(send).toHaveBeenCalledTimes(1);
    const sent = send.mock.calls[0]?.[0];
    expect(sent).toMatchObject({
      id: "offline-1",
      sessionId: "sess_1",
      body: "hello while offline",
      state: "sending",
    });
    expect(queueText()).toContain("No messages are waiting to send.");
    expect(root.querySelector(".m4-composer-connectivity")?.textContent).toBe(
      "Online.",
    );
    expect(root.querySelector(".m4-composer-send")?.textContent).toBe(
      "Send message",
    );
    shell.stop();
  });

  it("marks permanent delivery failures and retries them on demand", async () => {
    const send = vi
      .fn<OutboundTransport["send"]>()
      .mockResolvedValueOnce({ status: 400 })
      .mockResolvedValueOnce({ status: 200 });
    const { root, shell } = mount(
      baseOptions({
        transport: { send },
        connectivity: manualConnectivity(true),
        createId: () => "perm-1",
      }),
    );
    await shell.start();
    shell.showSession({ kind: "session", id: "sess_1" });

    const input = root.querySelector(".m4-composer-input") as HTMLTextAreaElement;
    input.value = "bad request";
    (root.querySelector(".m4-composer-send") as HTMLButtonElement).click();
    await flush();

    expect(send).toHaveBeenCalledTimes(1);
    const queueText = () => root.querySelector(".m4-outbound-host")?.textContent ?? "";
    expect(queueText()).toContain("Failed: HTTP 400");
    const retry = findButton(root, "Retry");
    expect(retry.getAttribute("aria-label")).toContain("Retry message:");
    retry.click();
    await flush();

    expect(send).toHaveBeenCalledTimes(2);
    expect(queueText()).toContain("No messages are waiting to send.");
    expect(root.querySelector(".m4-outbound-summary")?.textContent).toContain(
      "0 waiting",
    );
    shell.stop();
  });

  it("edits and cancels queued messages from the pending view", async () => {
    const connectivity = manualConnectivity(false);
    const { root, shell } = mount(
      baseOptions({
        connectivity,
        createId: () => "edit-1",
      }),
    );
    await shell.start();
    shell.showSession({ kind: "session", id: "sess_1" });

    const input = root.querySelector(".m4-composer-input") as HTMLTextAreaElement;
    input.value = "first draft";
    (root.querySelector(".m4-composer-send") as HTMLButtonElement).click();
    await flush();
    expect(root.querySelector(".m4-outbound-host")?.textContent).toContain(
      "first draft",
    );

    findButton(root, "Edit").click();
    const editorSection = root.querySelector(".m4-queue-editor") as HTMLElement;
    expect(editorSection.hidden).toBe(false);
    const editorInput = root.querySelector(
      ".m4-queue-editor-input",
    ) as HTMLTextAreaElement;
    expect(editorInput.value).toBe("first draft");
    editorInput.value = "revised draft";
    (root.querySelector(".m4-queue-editor-save") as HTMLButtonElement).click();
    await flush();
    expect(editorSection.hidden).toBe(true);
    expect(root.querySelector(".m4-outbound-host")?.textContent).toContain(
      "revised draft",
    );
    expect(shell.getQueueState().pending[0]?.body).toBe("revised draft");

    const cancel = [...root.querySelectorAll(".m4-outbound-host button")].find(
      (button) => button.textContent?.trim() === "Cancel",
    ) as HTMLButtonElement;
    cancel.click();
    await flush();
    expect(root.querySelector(".m4-outbound-host")?.textContent).toContain(
      "No messages are waiting to send.",
    );
    expect(shell.getQueueState().pending).toEqual([]);
    shell.stop();
  });

  it("retries transient failures with bounded backoff timers", async () => {
    const clock = fakeNow(10_000);
    const scheduler = manualScheduler();
    const send = vi
      .fn<OutboundTransport["send"]>()
      .mockRejectedValueOnce(new Error("network down"))
      .mockResolvedValueOnce({ status: 202 });
    const { root, shell } = mount(
      baseOptions({
        transport: { send },
        connectivity: manualConnectivity(true),
        scheduler,
        now: clock.now,
        retryBaseMs: 1_000,
        retryFactor: 2,
        retryMaxMs: 1_500,
        maxAttempts: 3,
        createId: () => "retry-1",
      }),
    );
    await shell.start();
    shell.showSession({ kind: "session", id: "sess_1" });

    const input = root.querySelector(".m4-composer-input") as HTMLTextAreaElement;
    input.value = "retry me";
    (root.querySelector(".m4-composer-send") as HTMLButtonElement).click();
    await flush();

    expect(send).toHaveBeenCalledTimes(1);
    expect(scheduler.timers).toHaveLength(1);
    expect(scheduler.timers[0]?.ms).toBe(1_000);
    expect(root.querySelector(".m4-outbound-host")?.textContent).toContain(
      "Waiting to retry",
    );

    clock.advance(1_000);
    scheduler.timers[0]?.handler();
    await flush();
    expect(send).toHaveBeenCalledTimes(2);
    expect(root.querySelector(".m4-outbound-host")?.textContent).toContain(
      "No messages are waiting to send.",
    );
    shell.stop();
  });
});
