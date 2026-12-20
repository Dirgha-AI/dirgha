// @vitest-environment jsdom
import { beforeEach, describe, expect, it } from "vitest";
import { createComputerView } from "./computer-view.js";
import { createFakeMobileClient, createUnavailableClient } from "./fake-client.js";

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);

let root;
beforeEach(() => {
  document.body.innerHTML = '<main id="computer-root"></main>';
  root = document.getElementById("computer-root");
});

describe("mobile computer-use view", () => {
  it("shows an honest offline state when no bridge is connected", async () => {
    const view = createComputerView({ root, client: null });
    await view.refresh();
    expect(root.querySelector(".computer-view")?.getAttribute("data-offline")).toBe("true");
    expect(root.textContent).toContain("Engine offline: No Savvy bridge is connected on this device");
    expect(root.textContent).toContain("The computer-use engine is not reachable");
    for (const button of root.querySelectorAll("button")) {
      expect(button.disabled).toBe(true);
    }
    expect(root.textContent).toContain("No events yet.");
    expect(root.textContent).toContain("No screenshots yet.");
  });

  it("reports an unavailable engine reason honestly", async () => {
    const client = createUnavailableClient("Engine offline on this phone");
    const view = createComputerView({ root, client });
    await view.refresh();
    expect(root.textContent).toContain("Engine offline: Engine offline on this phone");
    expect(view.state.task).toBeNull();
  });

  it("renders status, events and screenshots from the fake adapter", async () => {
    const client = createFakeMobileClient();
    const view = createComputerView({ root, client });
    await view.startTask("File the invoice");
    expect(root.textContent).toContain("Agent is driving");
    expect(root.textContent).toContain("mobile-task-1 · desktop");
    expect(root.textContent).toContain("started desktop task");

    client.emitEvent("mobile-task-1", "log", "typed password=hunter2secret");
    client.addScreenshot("mobile-task-1", {
      id: "shot-1",
      mediaType: "image/png",
      data: PNG,
      width: 320,
      height: 200,
      capturedAt: null,
    });
    await view.refresh();
    expect(root.textContent).toContain("[REDACTED]");
    expect(root.textContent).not.toContain("hunter2secret");
    const img = root.querySelector("img");
    expect(img?.getAttribute("src")).toBe("data:image/png;base64,iVBORw==");
    expect(root.textContent).toContain("shot-1 · 320×200");
  });

  it("lets the user approve or deny a destructive request", async () => {
    const client = createFakeMobileClient();
    const view = createComputerView({ root, client });
    await view.startTask("Clean up drafts");
    client.emitApprovalRequest("mobile-task-1", {
      id: "approval-1",
      action: "delete draft",
      risk: "destructive",
      summary: "Delete the draft document",
    });
    await view.refresh();
    expect(root.textContent).toContain("Approvals");
    expect(root.textContent).toContain("delete draft");

    const deny = [...root.querySelectorAll("button")].find((b) => b.textContent === "Deny");
    deny.click();
    await new Promise((resolve) => setTimeout(resolve, 0));
    await view.refresh();
    expect(client.calls).toContain("respond");
    expect(root.textContent).not.toContain("delete draft");
    expect(root.textContent).toContain("denied approval-1");
  });

  it("stops the task from the control row", async () => {
    const client = createFakeMobileClient();
    const view = createComputerView({ root, client });
    await view.startTask("Open report");
    const stop = [...root.querySelectorAll("button")].find((b) => b.textContent === "Stop");
    stop.click();
    await new Promise((resolve) => setTimeout(resolve, 0));
    await view.refresh();
    expect(client.calls).toContain("stop");
    expect(root.textContent).toContain("Task stopped");
  });
});
