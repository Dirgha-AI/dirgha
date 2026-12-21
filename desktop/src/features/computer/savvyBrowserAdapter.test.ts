import { describe, expect, it } from "vitest";
import { SavvyBrowserBridge } from "./savvyBrowserAdapter";
import { FakeDesktopSavvyClient } from "./fakeSavvyClient";

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);

describe("SavvyBrowserBridge", () => {
  it("implements the browser bridge over the Savvy task client", async () => {
    const fake = new FakeDesktopSavvyClient();
    const bridge = new SavvyBrowserBridge(fake);
    const page = await bridge.load("http://localhost:3000/");
    expect(page.url).toBe("http://localhost:3000/");
    expect(bridge.taskId).toBeNull();
    expect(fake.calls).not.toContain("startTask");

    const seen: string[] = [];
    const unsubscribe = bridge.onConsole((entry) => seen.push(entry.text));
    await bridge.runStep({
      id: "step-1",
      kind: "click",
      label: "click #open",
      target: "#open",
    });
    expect(fake.calls).toContain("startTask");
    expect(fake.calls).toContain("inject");
    expect(bridge.taskId).toBe("desktop-task-1");
    expect(bridge.consoleEntries().some((entry) => entry.text.includes("started browser task"))).toBe(true);
    expect(seen.length).toBeGreaterThan(0);
    unsubscribe();
  });

  it("pauses the task on take-over and stops it through stop()", async () => {
    const fake = new FakeDesktopSavvyClient();
    const bridge = new SavvyBrowserBridge(fake);
    await bridge.load("http://localhost:3000/");
    await bridge.runStep({ id: "s1", kind: "read", label: "read page", target: "" });
    bridge.setAgentControl(false);
    await Promise.resolve();
    expect(fake.calls).toContain("pause");
    await bridge.stop();
    expect(fake.calls).toContain("stop");
    expect(bridge.consoleEntries().some((entry) => entry.text === "stopped")).toBe(true);
  });

  it("maps the latest PNG screenshot and refuses missing or non-PNG captures", async () => {
    const fake = new FakeDesktopSavvyClient();
    const bridge = new SavvyBrowserBridge(fake);
    await bridge.load("http://localhost:3000/");
    await expect(bridge.screenshot()).rejects.toThrow(/No Dirgha Computer Use task/);
    await bridge.runStep({ id: "s1", kind: "read", label: "read page", target: "" });
    await expect(bridge.screenshot()).rejects.toThrow(/No screenshot/);

    fake.addScreenshot("desktop-task-1", {
      id: "shot-1",
      mediaType: "image/jpeg",
      data: PNG,
      width: 10,
      height: 10,
      capturedAt: null,
    });
    await expect(bridge.screenshot()).rejects.toThrow(/expects image\/png/);

    fake.addScreenshot("desktop-task-1", {
      id: "shot-2",
      mediaType: "image/png",
      data: PNG,
      width: 320,
      height: 200,
      capturedAt: null,
    });
    const shot = await bridge.screenshot();
    expect(shot.mediaType).toBe("image/png");
    expect(shot.width).toBe(320);
    expect(shot.data).toEqual(PNG);
  });

  it("reports an unavailable engine on load and redacts event text", async () => {
    const offline = new FakeDesktopSavvyClient({
      health: { available: false, reason: "no engine" },
    });
    await expect(new SavvyBrowserBridge(offline).load("http://localhost:3000/")).rejects.toThrow(
      /Dirgha Computer Use engine unavailable: no engine/,
    );

    const fake = new FakeDesktopSavvyClient();
    const bridge = new SavvyBrowserBridge(fake);
    await bridge.load("http://localhost:3000/");
    await bridge.runStep({ id: "s1", kind: "read", label: "read page", target: "" });
    fake.emitEvent("desktop-task-1", "log", "typed token=abcdef123456");
    await bridge.syncEvents();
    const text = bridge.consoleEntries().map((entry) => entry.text).join("\n");
    expect(text).toContain("[REDACTED]");
    expect(text).not.toContain("abcdef123456");
  });
});
