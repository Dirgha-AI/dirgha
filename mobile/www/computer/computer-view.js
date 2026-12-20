/**
 * Minimal mobile computer-use task view.
 *
 * Renders one task over the Savvy bridge contract: status, event log,
 * approve/deny for pending destructive actions, and the screenshot list.
 * With no client (the default on a phone with no paired engine) it shows
 * an honest offline state and disables every action.
 */

import { createUnavailableClient, redactText } from "./fake-client.js";

const PHASE_TEXT = {
  idle: "No task yet",
  running: "Agent is driving",
  paused: "Agent paused",
  waiting_approval: "Waiting for approval",
  stopped: "Task stopped",
  completed: "Task completed",
  failed: "Task failed",
};

function bytesToBase64(data) {
  let binary = "";
  for (const byte of data) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function el(doc, tag, attrs = {}, text = "") {
  const node = doc.createElement(tag);
  for (const [key, value] of Object.entries(attrs)) {
    if (value === undefined || value === null) continue;
    node.setAttribute(key, String(value));
  }
  if (text) node.textContent = text;
  return node;
}

export function createComputerView({ root, client = null, taskId = null }) {
  const doc = root.ownerDocument;
  const activeClient = client ?? createUnavailableClient("No Savvy bridge is connected on this device");
  let currentTaskId = taskId;
  let currentTask = null;
  let events = [];
  let artifacts = [];
  let resolved = new Set();
  let unavailableReason = null;
  let error = null;

  async function refresh() {
    error = null;
    try {
      const health = await activeClient.health();
      if (!health.available) {
        unavailableReason = health.reason ?? "Savvy engine is unavailable";
        currentTask = null;
        events = [];
        artifacts = [];
        render();
        return;
      }
      unavailableReason = null;
      if (currentTaskId) {
        currentTask = await activeClient.status(currentTaskId);
        events = (await activeClient.events(currentTaskId)).slice(-100).map((event) => ({
          ...event,
          message: redactText(event.message),
        }));
        const shots = await activeClient.screenshots(currentTaskId);
        artifacts = shots.map((shot) => ({
          id: shot.id,
          mediaType: shot.mediaType,
          base64: bytesToBase64(shot.data),
          width: shot.width,
          height: shot.height,
        }));
      }
    } catch (cause) {
      error = cause instanceof Error ? cause.message : String(cause);
    }
    render();
  }

  async function act(action) {
    error = null;
    try {
      await action();
    } catch (cause) {
      error = cause instanceof Error ? cause.message : String(cause);
    }
    await refresh();
  }

  function render() {
    root.replaceChildren();
    const wrap = el(doc, "section", { class: "computer-view" });
    wrap.setAttribute("data-offline", unavailableReason ? "true" : "false");

    const header = el(doc, "header");
    header.append(el(doc, "h1", {}, "Computer task"));
    header.append(
      el(
        doc,
        "p",
        { class: "engine-status", role: "status" },
        unavailableReason
          ? `Engine offline: ${unavailableReason}`
          : "Savvy bridge connected",
      ),
    );
    wrap.append(header);

    if (unavailableReason) {
      const offline = el(doc, "p", { class: "offline-note", role: "alert" },
        "The computer-use engine is not reachable from this device. Start it on a paired host to control tasks here.");
      wrap.append(offline);
    }
    if (error) {
      wrap.append(el(doc, "p", { class: "error", role: "alert" }, redactText(error)));
    }

    const status = el(doc, "section", { class: "task-status", "aria-label": "Task status" });
    status.append(
      el(doc, "strong", {}, PHASE_TEXT[currentTask?.phase ?? "idle"] ?? "Unknown state"),
    );
    if (currentTask) {
      status.append(el(doc, "span", {}, `${currentTask.taskId} · ${currentTask.target ?? "desktop"}`));
      status.append(el(doc, "small", {}, currentTask.intent));
    }
    const controls = el(doc, "div", { class: "controls" });
    const pauseBtn = el(doc, "button", { type: "button" }, "Take over");
    pauseBtn.disabled = unavailableReason !== null || !currentTask || currentTask.phase !== "running";
    pauseBtn.addEventListener("click", () =>
      act(async () => {
        if (currentTask) currentTask = await activeClient.pause(currentTask.taskId);
      }),
    );
    const stopBtn = el(doc, "button", { type: "button", class: "stop" }, "Stop");
    stopBtn.disabled =
      unavailableReason !== null ||
      !currentTask ||
      !["running", "paused", "waiting_approval"].includes(currentTask.phase);
    stopBtn.addEventListener("click", () =>
      act(async () => {
        if (currentTask) currentTask = await activeClient.stop(currentTask.taskId);
      }),
    );
    const refreshBtn = el(doc, "button", { type: "button" }, "Refresh");
    refreshBtn.disabled = unavailableReason !== null;
    refreshBtn.addEventListener("click", () => void refresh());
    controls.append(pauseBtn, stopBtn, refreshBtn);
    status.append(controls);
    wrap.append(status);

    const pending = events.filter(
      (event) =>
        event.kind === "approval_request" &&
        event.approval &&
        !resolved.has(event.approval.id),
    );
    if (pending.length > 0) {
      const approvals = el(doc, "section", { class: "approvals", "aria-label": "Pending approvals" });
      approvals.append(el(doc, "h2", {}, "Approvals"));
      for (const event of pending) {
        const card = el(doc, "article", { class: "approval" });
        card.append(el(doc, "strong", {}, event.approval.action));
        card.append(el(doc, "span", { class: "risk" }, event.approval.risk));
        card.append(el(doc, "p", {}, redactText(event.approval.summary)));
        const approve = el(doc, "button", { type: "button" }, "Approve");
        const deny = el(doc, "button", { type: "button" }, "Deny");
        approve.disabled = unavailableReason !== null;
        deny.disabled = unavailableReason !== null;
        approve.addEventListener("click", () =>
          act(async () => {
            await activeClient.respond({
              taskId: currentTask.taskId,
              approvalId: event.approval.id,
              decision: "approve",
            });
            resolved.add(event.approval.id);
          }),
        );
        deny.addEventListener("click", () =>
          act(async () => {
            await activeClient.respond({
              taskId: currentTask.taskId,
              approvalId: event.approval.id,
              decision: "deny",
            });
            resolved.add(event.approval.id);
          }),
        );
        card.append(approve, deny);
        approvals.append(card);
      }
      wrap.append(approvals);
    }

    const eventSection = el(doc, "section", { class: "events", "aria-label": "Task events" });
    eventSection.append(el(doc, "h2", {}, "Events"));
    if (events.length === 0) {
      eventSection.append(el(doc, "p", { class: "muted" }, "No events yet."));
    } else {
      const list = el(doc, "ol");
      for (const event of events) {
        const item = el(doc, "li", { "data-level": event.level });
        item.append(el(doc, "span", { class: "level" }, event.level));
        item.append(el(doc, "code", {}, redactText(event.message)));
        list.append(item);
      }
      eventSection.append(list);
    }
    wrap.append(eventSection);

    const shotSection = el(doc, "section", { class: "screenshots", "aria-label": "Screenshots" });
    shotSection.append(el(doc, "h2", {}, "Screenshots"));
    if (artifacts.length === 0) {
      shotSection.append(el(doc, "p", { class: "muted" }, "No screenshots yet."));
    } else {
      for (const shot of artifacts) {
        const figure = el(doc, "figure", { class: "screenshot" });
        const img = el(doc, "img", {
          src: `data:${shot.mediaType};base64,${shot.base64}`,
          alt: `Screenshot ${shot.id}`,
        });
        figure.append(img);
        figure.append(el(doc, "figcaption", {}, `${shot.id} · ${shot.width}×${shot.height}`));
        shotSection.append(figure);
      }
    }
    wrap.append(shotSection);

    root.append(wrap);
  }

  return {
    refresh,
    render,
    async startTask(intent) {
      error = null;
      try {
        const snapshot = await activeClient.startTask({ intent });
        currentTaskId = snapshot.taskId;
        currentTask = snapshot;
        resolved = new Set();
      } catch (cause) {
        error = cause instanceof Error ? cause.message : String(cause);
      }
      await refresh();
    },
    get state() {
      return {
        unavailableReason,
        error,
        task: currentTask,
        events,
        artifacts,
      };
    },
  };
}

// Auto-mount in the standalone page; tests import the factory directly.
if (typeof document !== "undefined" && typeof window !== "undefined") {
  const mount = document.getElementById("computer-root");
  if (mount && window.__DIRGHA_COMPUTER_CLIENT__ !== undefined) {
    const view = createComputerView({
      root: mount,
      client: window.__DIRGHA_COMPUTER_CLIENT__,
      taskId: window.__DIRGHA_COMPUTER_TASK_ID__ ?? null,
    });
    window.__DIRGHA_COMPUTER_VIEW__ = view;
    void view.refresh();
  } else if (mount) {
    const view = createComputerView({ root: mount, client: null });
    window.__DIRGHA_COMPUTER_VIEW__ = view;
    void view.refresh();
  }
}
