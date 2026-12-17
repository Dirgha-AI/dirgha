import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";

import type { AnyRpcNotification, ClientRuntime } from "../../rpc/contracts";
import { approvalFromEvent, DictationPanel, riskTone } from "./DictationPanel";

type Handler = (params: any) => unknown | Promise<unknown>;

/**
 * The smallest honest ClientRuntime: records every RPC call, lets a test
 * choose what each method returns, and hands notifications to the panel the
 * same way the real runtime does.
 */
class FakeRuntime {
  readonly calls: Array<{ method: string; params: unknown }> = [];
  readonly handlers = new Map<string, Handler>();
  readonly listeners = new Set<(notification: AnyRpcNotification) => void>();
  offCount = 0;

  request = async (method: string, params: unknown): Promise<unknown> => {
    this.calls.push({ method, params });
    const handler = this.handlers.get(method);
    if (!handler) throw new Error(`unexpected RPC method: ${method}`);
    return handler(params);
  };

  onNotification = async (
    listener: (notification: AnyRpcNotification) => void,
  ): Promise<() => void> => {
    this.listeners.add(listener);
    return () => {
      this.offCount += 1;
      this.listeners.delete(listener);
    };
  };

  emit(notification: AnyRpcNotification): void {
    for (const listener of [...this.listeners]) listener(notification);
  }

  callsTo(method: string): Array<{ method: string; params: unknown }> {
    return this.calls.filter((call) => call.method === method);
  }

  asRuntime(): ClientRuntime {
    return this as unknown as ClientRuntime;
  }
}

function fakeRuntime(): FakeRuntime {
  const runtime = new FakeRuntime();
  runtime.handlers.set("savvy/voice/start", () => ({
    sessionId: "sess-1",
    transport: "websocket",
    sampleRate: 16000,
  }));
  runtime.handlers.set("savvy/voice/stop", () => ({
    text: "hello world",
    seconds: 1.5,
  }));
  runtime.handlers.set("savvy/dictation/write", () => ({
    ok: true,
    sink: "frontmost",
  }));
  runtime.handlers.set("savvy/computeruse/plan", () => ({
    planId: "plan-1",
    steps: [
      { kind: "click", target: { ref: 4 }, risk: "read" },
      { kind: "type", target: { ref: 5 }, risk: "write" },
      { kind: "submit", target: { point: [10, 20] }, risk: "destructive" },
    ],
  }));
  runtime.handlers.set("savvy/computeruse/act", (params: { stepIndex: number }) =>
    params.stepIndex === 1
      ? { status: "needs-approval", reason: "write outside the sandbox" }
      : { status: "executed", receiptHash: "rcpt-1" },
  );
  runtime.handlers.set("approval/respond", () => ({ approval: null }));
  runtime.handlers.set("savvy/kill", () => ({ stopped: true }));
  return runtime;
}

function partialNotification(text: string, final = false): AnyRpcNotification {
  return {
    jsonrpc: "2.0",
    method: "savvy.voice.partial",
    params: { sessionId: "sess-1", text, final },
  };
}

function approvalRequested(
  approvalId: string,
  stepIndex: number | null = null,
): AnyRpcNotification {
  return {
    jsonrpc: "2.0",
    method: "approval.requested",
    params: {
      eventId: `evt-${approvalId}`,
      sequence: 1,
      type: "approval.requested",
      threadId: "thread-1",
      turnId: null,
      itemId: null,
      timestamp: "2026-12-18T00:00:00Z",
      payload: {
        approvalId,
        reason: "write outside the sandbox",
        ...(stepIndex === null ? {} : { stepIndex }),
      },
    },
  };
}

describe("DictationPanel", () => {
  afterEach(() => {
    cleanup();
  });

  it("starts and stops a voice session, then types the transcript", async () => {
    const runtime = fakeRuntime();
    render(<DictationPanel runtime={runtime.asRuntime()} />);

    fireEvent.click(screen.getByRole("button", { name: /^start$/i }));
    await screen.findByText("Live");
    expect(runtime.callsTo("savvy/voice/start")[0].params).toEqual({
      mode: "toggle",
      provider: "openrouter",
    });

    fireEvent.click(screen.getByRole("button", { name: /^stop$/i }));
    await waitFor(() =>
      expect(runtime.callsTo("savvy/voice/stop")).toHaveLength(1),
    );
    expect(runtime.callsTo("savvy/voice/stop")[0].params).toEqual({
      sessionId: "sess-1",
    });
    const transcript = screen.getByLabelText(
      /final transcript/i,
    ) as HTMLTextAreaElement;
    await waitFor(() => expect(transcript.value).toBe("hello world"));

    fireEvent.click(screen.getByRole("button", { name: /type it/i }));
    await waitFor(() =>
      expect(runtime.callsTo("savvy/dictation/write")).toHaveLength(1),
    );
    expect(runtime.callsTo("savvy/dictation/write")[0].params).toEqual({
      text: "hello world",
    });
  });

  it("marks a button busy and disabled while its request is in flight", async () => {
    const runtime = fakeRuntime();
    let resolveStart: (value: unknown) => void = () => {};
    runtime.handlers.set(
      "savvy/voice/start",
      () =>
        new Promise((resolve) => {
          resolveStart = resolve;
        }),
    );
    render(<DictationPanel runtime={runtime.asRuntime()} />);

    fireEvent.click(screen.getByRole("button", { name: /^start$/i }));
    const start = screen.getByRole("button", {
      name: /^start$/i,
    }) as HTMLButtonElement;
    expect(start.disabled).toBe(true);
    expect(start.getAttribute("aria-busy")).toBe("true");

    await act(async () => {
      resolveStart({ sessionId: "sess-1", transport: "websocket", sampleRate: 16000 });
    });
    await screen.findByText("Live");
    expect(start.getAttribute("aria-busy")).toBe("false");
  });

  it("streams partial transcript text and adopts the final one", async () => {
    const runtime = fakeRuntime();
    render(<DictationPanel runtime={runtime.asRuntime()} />);
    await waitFor(() => expect(runtime.listeners.size).toBe(1));

    act(() => runtime.emit(partialNotification("hello wor")));
    expect(
      screen.getByRole("status", { name: /live transcript/i }).textContent,
    ).toBe("hello wor");

    act(() => runtime.emit(partialNotification("hello world", true)));
    expect(
      screen.getByRole("status", { name: /live transcript/i }).textContent,
    ).toBe("hello world");
    expect(
      (screen.getByLabelText(/final transcript/i) as HTMLTextAreaElement).value,
    ).toBe("hello world");
  });

  it("opens an approval card for a needs-approval step and responds only on click", async () => {
    const runtime = fakeRuntime();
    render(<DictationPanel runtime={runtime.asRuntime()} />);
    await waitFor(() => expect(runtime.listeners.size).toBe(1));

    fireEvent.change(screen.getByLabelText(/instruction/i), {
      target: { value: "open settings" },
    });
    fireEvent.click(screen.getByRole("button", { name: /^plan$/i }));
    await screen.findByText("click");

    expect(runtime.callsTo("savvy/computeruse/plan")[0].params).toEqual({
      instruction: "open settings",
      screen: { width: window.innerWidth, height: window.innerHeight },
    });
    // Risk words become badges; the destructive one is present.
    expect(screen.getByText("read")).toBeTruthy();
    expect(screen.getByText("destructive")).toBeTruthy();

    fireEvent.click(screen.getAllByRole("button", { name: /^act$/i })[1]);
    await waitFor(() =>
      expect(runtime.callsTo("savvy/computeruse/act")).toHaveLength(1),
    );
    expect(runtime.callsTo("savvy/computeruse/act")[0].params).toEqual({
      planId: "plan-1",
      stepIndex: 1,
    });
    // A needs-approval result alone never answers the approval.
    expect(runtime.callsTo("approval/respond")).toHaveLength(0);

    act(() => runtime.emit(approvalRequested("apr-1", 1)));
    const card = screen.getByRole("alert");
    expect(card.textContent).toContain("apr-1");
    expect(runtime.callsTo("approval/respond")).toHaveLength(0);

    fireEvent.click(screen.getByRole("button", { name: /approve once/i }));
    await waitFor(() =>
      expect(runtime.callsTo("approval/respond")).toHaveLength(1),
    );
    expect(runtime.callsTo("approval/respond")[0].params).toEqual({
      approvalId: "apr-1",
      decision: "approved_once",
    });

    act(() => runtime.emit(approvalRequested("apr-2")));
    fireEvent.change(screen.getByLabelText(/message \(optional\)/i), {
      target: { value: "not this time" },
    });
    fireEvent.click(screen.getByRole("button", { name: /^deny$/i }));
    await waitFor(() =>
      expect(runtime.callsTo("approval/respond")).toHaveLength(2),
    );
    expect(runtime.callsTo("approval/respond")[1].params).toEqual({
      approvalId: "apr-2",
      decision: "denied",
      message: "not this time",
    });
  });

  it("disables every action after kill until it is acknowledged", async () => {
    const runtime = fakeRuntime();
    render(<DictationPanel runtime={runtime.asRuntime()} />);

    fireEvent.click(screen.getByRole("button", { name: /^kill$/i }));
    await screen.findByText(/no action can run/i);
    expect(runtime.callsTo("savvy/kill")[0].params).toEqual({});
    expect(
      (screen.getByRole("button", { name: /^start$/i }) as HTMLButtonElement)
        .disabled,
    ).toBe(true);
    expect(
      (screen.getByRole("button", { name: /^kill$/i }) as HTMLButtonElement)
        .disabled,
    ).toBe(true);

    fireEvent.click(screen.getByRole("button", { name: /acknowledge/i }));
    expect(
      (screen.getByRole("button", { name: /^start$/i }) as HTMLButtonElement)
        .disabled,
    ).toBe(false);
  });

  it("renders an RPC error in an alert", async () => {
    const runtime = fakeRuntime();
    runtime.handlers.set("savvy/voice/start", () =>
      Promise.reject(new Error("voice backend offline")),
    );
    render(<DictationPanel runtime={runtime.asRuntime()} />);

    fireEvent.click(screen.getByRole("button", { name: /^start$/i }));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("voice backend offline");
  });

  it("disables controls when the runtime is unavailable", () => {
    render(<DictationPanel runtime={null} />);
    expect(screen.getByText(/runtime unavailable/i)).toBeTruthy();
    expect(
      (screen.getByRole("button", { name: /^start$/i }) as HTMLButtonElement)
        .disabled,
    ).toBe(true);
    expect(
      (screen.getByRole("button", { name: /^kill$/i }) as HTMLButtonElement)
        .disabled,
    ).toBe(true);
  });

  it("unsubscribes from notifications on unmount", async () => {
    const runtime = fakeRuntime();
    const view = render(<DictationPanel runtime={runtime.asRuntime()} />);
    await waitFor(() => expect(runtime.listeners.size).toBe(1));

    view.unmount();
    expect(runtime.offCount).toBe(1);
    expect(runtime.listeners.size).toBe(0);
  });
});

describe("dictation helpers", () => {
  it("maps risk words onto the four badge tones", () => {
    expect(riskTone("read")).toBe("read");
    expect(riskTone("write")).toBe("write");
    expect(riskTone("spend")).toBe("spend");
    expect(riskTone("destructive")).toBe("destructive");
    expect(riskTone("irreversible")).toBe("destructive");
    expect(riskTone("something-new")).toBe("unknown");
  });

  it("reads an approval id out of the event payload and refuses empty ones", () => {
    const approved = approvalFromEvent({
      eventId: "evt-1",
      sequence: 1,
      type: "approval.requested",
      threadId: "thread-1",
      turnId: null,
      itemId: null,
      timestamp: "2026-12-18T00:00:00Z",
      payload: { approvalId: "apr-9", reason: "spend", stepIndex: 2 },
    });
    expect(approved).toEqual({
      approvalId: "apr-9",
      reason: "spend",
      stepIndex: 2,
    });

    const empty = approvalFromEvent({
      eventId: "evt-2",
      sequence: 2,
      type: "approval.requested",
      threadId: "thread-1",
      turnId: null,
      itemId: null,
      timestamp: "2026-12-18T00:00:01Z",
      payload: {},
    });
    expect(empty).toBeNull();
  });
});
