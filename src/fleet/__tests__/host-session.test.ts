import { describe, expect, it } from "vitest";
import {
  BoundedQueue,
  CancelledError,
  HostPinError,
  HostPinStore,
  HostSession,
  QueueFullError,
  ReplayRefusedError,
  SESSION_SCHEMA,
  backoffFor,
  normalizeFingerprint,
  type HostDuplex,
  type HostFrame,
} from "../host-session.js";

const HOST_FP = "11111111111111111111111111111111";
const NEW_FP = "22222222222222222222222222222222";
const IMPOSTOR_FP = "33333333333333333333333333333333";
const HOST_ID = "host-abcdef0123456789";

let sessionCounter = 0;

function hostSessionFrame(fingerprint: string, sessionId: string): HostFrame {
  return {
    kind: "session",
    body: JSON.stringify({
      schema: SESSION_SCHEMA,
      session_id: sessionId,
      role: "host",
      channel_fingerprint: normalizeFingerprint(fingerprint),
    }),
  };
}

/** An authenticated duplex stand-in: the host speaks first, then answers each action. */
class FakeDuplex implements HostDuplex {
  readonly sent: HostFrame[] = [];
  private inbox: HostFrame[] = [];
  private waiting: { resolve: (frame: HostFrame) => void; reject: (error: Error) => void } | null = null;
  closed = false;
  onAction: (frame: HostFrame, duplex: FakeDuplex) => void;

  constructor(
    readonly peerFingerprint: string,
    options: { sessionId?: string; onAction?: (frame: HostFrame, duplex: FakeDuplex) => void } = {},
  ) {
    this.onAction = options.onAction ?? ((frame, duplex) => duplex.respond(frame));
    // The Rust host opens with its session frame, so the duplex already has one queued.
    const sessionId = options.sessionId ?? `${(++sessionCounter).toString(16).padStart(4, "0")}`.padEnd(32, "0");
    this.push(hostSessionFrame(peerFingerprint, sessionId));
  }

  async send(frame: HostFrame): Promise<void> {
    this.sent.push(frame);
    if (frame.kind === "action") this.onAction(frame, this);
  }

  async recv(): Promise<HostFrame> {
    const queued = this.inbox.shift();
    if (queued) return queued;
    if (this.closed) throw new Error("the host closed the connection");
    return new Promise<HostFrame>((resolve, reject) => {
      this.waiting = { resolve, reject };
    });
  }

  push(frame: HostFrame): void {
    const waiting = this.waiting;
    if (waiting) {
      this.waiting = null;
      waiting.resolve(frame);
      return;
    }
    this.inbox.push(frame);
  }

  /** Answer one action with an observation for the same action id. */
  respond(frame: HostFrame): void {
    const action = JSON.parse(frame.body) as { action_id: string };
    this.push({
      kind: "observation",
      body: JSON.stringify({
        action_id: action.action_id,
        host_id: HOST_ID,
        verb: "run",
        containment: "none",
        exit_code: 0,
        stdout: "ok\n",
        stderr: "",
        timed_out: false,
        duration_ms: 1,
        receipt: { seq: 0, action_id: action.action_id, host_id: HOST_ID, entry_hash: "00".repeat(32) },
      }),
    });
  }

  fail(message = "connection reset"): void {
    this.closed = true;
    const waiting = this.waiting;
    if (waiting) {
      this.waiting = null;
      waiting.reject(new Error(message));
    }
  }

  async close(): Promise<void> {
    this.fail("closed");
  }

  actionIds(): string[] {
    return this.sent
      .filter((frame) => frame.kind === "action")
      .map((frame) => (JSON.parse(frame.body) as { action_id: string }).action_id);
  }
}

function pinnedStore(): HostPinStore {
  const pins = new HostPinStore();
  pins.pin(HOST_FP, "workshop-3", 1);
  return pins;
}

function sessionFor(
  host: HostDuplex,
  options: {
    pins?: HostPinStore;
    hostFingerprint?: string;
    connect?: () => Promise<HostDuplex>;
    reconnect?: { maxAttempts: number; initialBackoffMs: number; maxBackoffMs: number; queueCapacity: number };
  } = {},
): HostSession {
  return new HostSession({
    connect: options.connect ?? (async () => host),
    pins: options.pins ?? pinnedStore(),
    hostFingerprint: options.hostFingerprint ?? HOST_FP,
    now: () => 1_700_000_000,
    sleep: async () => undefined,
    ...(options.reconnect ? { reconnect: options.reconnect } : {}),
  });
}

describe("host session", () => {
  it("establishes an authenticated session and dispatches one action", async () => {
    const host = new FakeDuplex(HOST_FP);
    const session = sessionFor(host);

    const frame = await session.dispatch({ action_id: "a1", command: "echo hi" });
    expect(frame.kind).toBe("observation");
    expect((JSON.parse(frame.body) as { action_id: string }).action_id).toBe("a1");

    // Both session frames crossed: the host's first, ours second.
    expect(host.sent.filter((sent) => sent.kind === "session")).toHaveLength(1);
    expect(host.actionIds()).toEqual(["a1"]);
    expect(session.sessionCount).toBe(1);
  });

  it("refuses a host key that is not the pinned one, and does not retry the refusal", async () => {
    let connects = 0;
    const impostor = new FakeDuplex(IMPOSTOR_FP);
    const session = sessionFor(impostor, {
      connect: async () => {
        connects += 1;
        return impostor;
      },
    });

    const failure = await session.dispatch({ action_id: "a1", command: "echo hi" }).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(HostPinError);
    expect((failure as HostPinError).code).toBe("HOST-KEY-UNPINNED");
    expect(connects).toBe(1, "a wrong key is an answer, not a transport fault to retry");
    expect(impostor.actionIds()).toEqual([], "nothing may be sent to a host whose key failed the pin");
    expect(impostor.closed).toBe(true);
  });

  it("refuses a replayed action id and a replayed session id", async () => {
    const host = new FakeDuplex(HOST_FP);
    const session = sessionFor(host);
    await session.dispatch({ action_id: "a1", command: "echo once" });

    await expect(session.dispatch({ action_id: "a1", command: "echo once" })).rejects.toThrow(ReplayRefusedError);
    expect(host.actionIds()).toEqual(["a1"], "a replay must not reach the host twice");

    // The host re-presenting a session id it already used is a replay of a whole session. The guard
    // is per peer and outlives the socket, so this is caught on the *next* connection, not just
    // inside one.
    const SESSION_ID = "a".repeat(32);
    let connections = 0;
    const replaySession = sessionFor(new FakeDuplex(HOST_FP), {
      connect: async () => {
        connections += 1;
        return new FakeDuplex(HOST_FP, {
          sessionId: SESSION_ID,
          onAction: (frame, duplex) => {
            const action = JSON.parse(frame.body) as { action_id: string };
            if (action.action_id === "b2") {
              duplex.fail("dropped while executing");
              return;
            }
            duplex.respond(frame);
          },
        });
      },
      reconnect: { maxAttempts: 3, initialBackoffMs: 1, maxBackoffMs: 2, queueCapacity: 4 },
    });

    await replaySession.dispatch({ action_id: "b1", command: "echo one" });
    await expect(replaySession.dispatch({ action_id: "b2", command: "echo two" })).rejects.toThrow(CancelledError);
    const replayed = await replaySession.dispatch({ action_id: "b3", command: "echo three" }).catch((error: unknown) => error);
    expect(replayed).toBeInstanceOf(ReplayRefusedError);
    expect(connections).toBe(2);
  });

  it("bounds the reconnect queue and refuses rather than evicting", async () => {
    const host = new FakeDuplex(HOST_FP);
    let release: (duplex: HostDuplex) => void = () => undefined;
    const gate = new Promise<HostDuplex>((resolve) => {
      release = resolve;
    });

    const session = sessionFor(host, {
      connect: () => gate,
      reconnect: { maxAttempts: 2, initialBackoffMs: 1, maxBackoffMs: 2, queueCapacity: 2 },
    });

    const first = session.dispatch({ action_id: "a1", command: "echo one" });
    const second = session.dispatch({ action_id: "a2", command: "echo two" });
    const third = session.dispatch({ action_id: "a3", command: "echo three" });
    await expect(session.dispatch({ action_id: "a4", command: "echo four" })).rejects.toThrow(QueueFullError);
    expect(session.refused).toBe(1);

    release(host);
    await Promise.all([first, second, third]);
    expect(host.actionIds()).toEqual(["a1", "a2", "a3"]);
  });

  it("cancels the action in flight when the channel dies and never re-sends it", async () => {
    const first = new FakeDuplex(HOST_FP, {
      onAction: (frame, duplex) => {
        const action = JSON.parse(frame.body) as { action_id: string };
        if (action.action_id === "a2") {
          duplex.fail("connection reset while executing");
          return;
        }
        duplex.respond(frame);
      },
    });
    const second = new FakeDuplex(HOST_FP);
    let connections = 0;
    const session = sessionFor(first, {
      connect: async () => {
        connections += 1;
        return connections === 1 ? first : second;
      },
      reconnect: { maxAttempts: 3, initialBackoffMs: 1, maxBackoffMs: 2, queueCapacity: 4 },
    });

    await session.dispatch({ action_id: "a1", command: "echo one" });

    const cancelled = await session.dispatch({ action_id: "a2", command: "echo two" }).catch((error: unknown) => error);
    expect(cancelled).toBeInstanceOf(CancelledError);
    expect((cancelled as CancelledError).actionId).toBe("a2");

    // The next action reconnects and runs; the cancelled one is not smuggled into the new session.
    await session.dispatch({ action_id: "a3", command: "echo three" });
    expect(second.actionIds()).toEqual(["a3"]);
    expect(first.actionIds()).toEqual(["a1", "a2"]);
    expect(session.sessionCount).toBe(2);
  });

  it("moves the pin on rotation and refuses the retired key", async () => {
    const pins = pinnedStore();
    expect(pins.rotate(HOST_FP, NEW_FP, "workshop-3", 2)).toBe(true);
    expect(pins.check(HOST_FP)).toBe("revoked");
    expect(pins.check(NEW_FP)).toBe("pinned");
    expect(pins.rotate("99999999999999999999999999999999", NEW_FP, "x", 3)).toBe(false);

    const retired = await sessionFor(new FakeDuplex(HOST_FP), { pins, hostFingerprint: NEW_FP })
      .dispatch({ action_id: "a1", command: "echo old" })
      .catch((error: unknown) => error);
    expect(retired).toBeInstanceOf(HostPinError);
    expect((retired as HostPinError).code).toBe("HOST-KEY-REVOKED");

    const rotated = sessionFor(new FakeDuplex(NEW_FP), { pins, hostFingerprint: NEW_FP });
    const frame = await rotated.dispatch({ action_id: "a2", command: "echo new" });
    expect(frame.kind).toBe("observation");
    expect(rotated.sessionCount).toBe(1);
  });

  it("refuses a revoked host even when first contact would otherwise be allowed", async () => {
    const pins = pinnedStore();
    expect(pins.revoke(HOST_FP, "host retired", 5)).toBe(true);
    expect(pins.revoke("99999999999999999999999999999999", "never pinned", 5)).toBe(false);

    expect(() => pins.verify(HOST_FP, true, 6)).toThrow(HostPinError);
    const session = new HostSession({
      connect: async () => new FakeDuplex(HOST_FP),
      pins,
      hostFingerprint: HOST_FP,
      allowFirstContact: true,
      now: () => 7,
      sleep: async () => undefined,
    });
    const failure = await session.dispatch({ action_id: "a1" }).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(HostPinError);
    expect((failure as HostPinError).code).toBe("HOST-KEY-REVOKED");
  });

  it("pins an unknown host only when first contact is enabled", async () => {
    const first = new HostPinStore();
    expect(() => first.verify(HOST_FP, false, 1)).toThrow(/HOST-KEY-UNPINNED/);

    const pins = new HostPinStore();
    const session = new HostSession({
      connect: async () => new FakeDuplex(HOST_FP),
      pins,
      hostFingerprint: HOST_FP,
      allowFirstContact: true,
      now: () => 10,
      sleep: async () => undefined,
    });
    await session.dispatch({ action_id: "a1", command: "echo hi" });
    expect(pins.check(HOST_FP)).toBe("pinned");
    expect(pins.record(HOST_FP)?.pinnedAtUnix).toBe(10);
    expect(pins.toJSON()).toHaveLength(1);
  });

  it("gives up with a named failure after the bounded reconnect attempts", async () => {
    let connects = 0;
    const session = sessionFor(new FakeDuplex(HOST_FP), {
      connect: async () => {
        connects += 1;
        throw new Error("relay unreachable");
      },
      reconnect: { maxAttempts: 2, initialBackoffMs: 1, maxBackoffMs: 2, queueCapacity: 1 },
    });
    const failure = await session.dispatch({ action_id: "a1" }).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message).toContain("HOST-UNREACHABLE");
    expect((failure as Error).message).toContain("3 attempt(s)");
    expect(connects).toBe(3);
  });
});

describe("host session primitives", () => {
  it("caps the backoff curve", () => {
    const policy = { maxAttempts: 5, initialBackoffMs: 100, maxBackoffMs: 500, queueCapacity: 1 };
    expect(backoffFor(policy, 1)).toBe(100);
    expect(backoffFor(policy, 2)).toBe(200);
    expect(backoffFor(policy, 3)).toBe(400);
    expect(backoffFor(policy, 4)).toBe(500);
    expect(backoffFor(policy, 40)).toBe(500);
  });

  it("refuses a queue whose capacity could hold nothing", () => {
    expect(() => new BoundedQueue(0)).toThrow();
    const queue = new BoundedQueue<number>(1);
    expect(queue.push(1)).toBe(true);
    expect(queue.push(2)).toBe(false);
    expect(queue.refused).toBe(1);
    expect(queue.drain()).toEqual([1]);
  });

  it("treats a session frame with a foreign schema as a protocol failure", async () => {
    const hostile = new FakeDuplex(HOST_FP, { sessionId: "b".repeat(32) });
    // Replace the queued opening frame with one that names a different schema.
    await hostile.recv();
    hostile.push({ kind: "session", body: JSON.stringify({ schema: "someone.else/v9", session_id: "b".repeat(32) }) });
    const session = sessionFor(new FakeDuplex(HOST_FP), {
      connect: async () => {
        throw new Error("unused");
      },
    });
    const pins = pinnedStore();
    const real = new HostSession({
      connect: async () => hostile,
      pins,
      hostFingerprint: HOST_FP,
      now: () => 1,
      sleep: async () => undefined,
    });
    const failure = await real.dispatch({ action_id: "a1" }).catch((error: unknown) => error);
    expect((failure as Error).message).toContain("SESSION-INVALID");
    expect(session.sessionCount).toBe(0);
  });
});
