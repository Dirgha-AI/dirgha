import { describe, expect, it } from "vitest";

import {
  parseLaunchRequest,
  startSingleInstance,
  type LaunchRequest,
  type SingleInstanceHost,
} from "./singleInstance";

/** A fake native app: one lock, a window list, and IPC between launches. */
class FakeApp implements SingleInstanceHost {
  locked = false;
  opened: LaunchRequest[] = [];
  delivered: LaunchRequest[] = [];
  forwarded: LaunchRequest[] = [];
  focusCount = 0;
  private listeners = new Set<(request: LaunchRequest) => void>();

  acquireLock(): boolean {
    if (this.locked) return false;
    this.locked = true;
    return true;
  }

  focusMainWindow(): boolean {
    this.focusCount += 1;
    return this.opened.length > 0;
  }

  openMainWindow(request: LaunchRequest): void {
    this.opened.push(request);
  }

  deliverToMainWindow(request: LaunchRequest): void {
    this.delivered.push(request);
  }

  forwardToRunningInstance(request: LaunchRequest): boolean {
    this.forwarded.push(request);
    for (const listener of this.listeners) listener(request);
    return this.listeners.size > 0;
  }

  onSecondInstance(listener: (request: LaunchRequest) => void): () => void {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  }
}

describe("parseLaunchRequest", () => {
  it("treats bare arguments as paths to open", () => {
    expect(parseLaunchRequest(["/work/one", "/work/two"])).toEqual({
      kind: "open",
      paths: ["/work/one", "/work/two"],
    });
  });

  it("ignores flags and repeats", () => {
    expect(
      parseLaunchRequest(["--new-window", "/work/one", "/work/one"]),
    ).toEqual({ kind: "open", paths: ["/work/one"] });
  });

  it("reads paths out of a deep link", () => {
    expect(
      parseLaunchRequest([
        "dirgha://open?path=%2Fwork%2Fone&path=%2Fwork%2Ftwo",
      ]),
    ).toEqual({
      kind: "deep-link",
      url: "dirgha://open?path=%2Fwork%2Fone&path=%2Fwork%2Ftwo",
      paths: ["/work/one", "/work/two"],
    });
  });

  it("reads a deep-link pathname and keeps extra CLI paths", () => {
    expect(
      parseLaunchRequest(["dirgha://open/work/one", "/work/two"]),
    ).toEqual({
      kind: "deep-link",
      url: "dirgha://open/work/one",
      paths: ["work/one", "/work/two"],
    });
  });

  it("does not mistake another scheme for a Dirgha link", () => {
    expect(parseLaunchRequest(["https://example.com/dirgha"])).toEqual({
      kind: "open",
      paths: ["https://example.com/dirgha"],
    });
  });

  it("is an empty open request with no arguments", () => {
    expect(parseLaunchRequest([])).toEqual({ kind: "open", paths: [] });
  });
});

describe("startSingleInstance", () => {
  it("opens one window on the first launch", () => {
    const app = new FakeApp();
    const start = startSingleInstance(app, ["/work/one"]);
    expect(start).toEqual({
      role: "primary",
      request: { kind: "open", paths: ["/work/one"] },
      forwarded: false,
    });
    expect(app.opened).toEqual([{ kind: "open", paths: ["/work/one"] }]);
    expect(app.focusCount).toBe(0);
  });

  it("focuses the running window and forwards a second launch instead of opening another", () => {
    const app = new FakeApp();
    startSingleInstance(app, ["/work/one"]);
    const second = startSingleInstance(app, ["dirgha://open?path=%2Fwork%2Ftwo"]);

    expect(second.role).toBe("secondary");
    expect(second.forwarded).toBe(true);
    expect(app.opened).toHaveLength(1);
    expect(app.focusCount).toBe(1);
    expect(app.forwarded).toEqual([
      {
        kind: "deep-link",
        url: "dirgha://open?path=%2Fwork%2Ftwo",
        paths: ["/work/two"],
      },
    ]);
    expect(app.delivered).toEqual([
      {
        kind: "deep-link",
        url: "dirgha://open?path=%2Fwork%2Ftwo",
        paths: ["/work/two"],
      },
    ]);
  });

  it("forwards a CLI path from a second launch", () => {
    const app = new FakeApp();
    startSingleInstance(app, []);
    startSingleInstance(app, ["/work/two"]);

    expect(app.opened).toHaveLength(1);
    expect(app.delivered).toEqual([{ kind: "open", paths: ["/work/two"] }]);
  });

  it("still raises the window when the running instance cannot take the request yet", () => {
    // The lock is held, but its owner has not subscribed to second launches.
    const app = new FakeApp();
    app.locked = true;
    const start = startSingleInstance(app, ["/work/two"]);

    expect(start.role).toBe("secondary");
    expect(start.forwarded).toBe(false);
    expect(app.opened).toHaveLength(0);
    expect(app.focusCount).toBe(1);
  });
});
