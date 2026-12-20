/**
 * Mobile-side Savvy client contract + in-memory fake adapter.
 *
 * Mirrors the core bridge contract (`src/savvy/contract.ts`): health,
 * capabilities, startTask, pause, stop, inject, respond, status, events,
 * screenshots. The phone app has no bundled engine; the default view is
 * the honest offline state, and the fake adapter exists for tests and
 * offline demos only.
 */

const REDACTED = "[REDACTED]";
const PATTERNS = [
  [/(\b(?:Bearer|Basic)\s+)[A-Za-z0-9._~+/=-]{8,}/gi, "$1" + REDACTED],
  [/\b(?:sk|rk)-[A-Za-z0-9_-]{12,}\b/g, REDACTED],
  [/\bgh[pousr]_[A-Za-z0-9]{16,}\b/g, REDACTED],
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, REDACTED],
  [
    /\b(api[_-]?key|token|secret|password|passwd)\b(\s*[:=]\s*)(["']?)([^\s"',;]{4,})\3/gi,
    "$1$2$3" + REDACTED + "$3",
  ],
];

export function redactText(value) {
  let output = String(value);
  for (const [pattern, replacement] of PATTERNS) {
    output = output.replace(pattern, replacement);
  }
  return output;
}

export function createUnavailableClient(reason) {
  const fail = () => {
    throw new Error(reason);
  };
  return {
    async health() {
      return { available: false, reason, engine: null, version: null };
    },
    capabilities: fail,
    startTask: fail,
    pause: fail,
    stop: fail,
    inject: fail,
    respond: fail,
    status: fail,
    events: fail,
    screenshots: fail,
  };
}

export function createFakeMobileClient(options = {}) {
  const health = {
    available: true,
    reason: null,
    engine: "savvy",
    version: "fake",
    ...(options.health ?? {}),
  };
  const tasks = new Map();
  const logs = new Map();
  const shots = new Map();
  const calls = [];
  let sequence = 0;
  let eventSeq = 0;

  const requireAvailable = () => {
    if (!health.available) throw new Error(health.reason ?? "Savvy engine is unavailable");
  };
  const task = (taskId) => {
    const snapshot = tasks.get(taskId);
    if (!snapshot) throw new Error(`unknown task: ${taskId}`);
    return snapshot;
  };
  const appendEvent = (taskId, kind, message, approval = null, level = "info") => {
    eventSeq += 1;
    const event = {
      seq: eventSeq,
      taskId,
      kind,
      level,
      message,
      at: null,
      approval,
    };
    const list = logs.get(taskId) ?? [];
    list.push(event);
    logs.set(taskId, list);
    return event;
  };

  return {
    calls,
    async health() {
      calls.push("health");
      return { ...health };
    },
    async capabilities() {
      calls.push("capabilities");
      requireAvailable();
      return {
        engine: "savvy",
        version: "fake",
        dryRunDefault: true,
        taskControl: true,
        approvals: true,
        screenshots: true,
        surfaces: ["desktop", "browser", "terminal", "phone"],
      };
    },
    async startTask(input) {
      calls.push("startTask");
      requireAvailable();
      sequence += 1;
      const taskId = input.taskId ?? `mobile-task-${sequence}`;
      const snapshot = {
        taskId,
        phase: "running",
        intent: input.intent,
        target: input.target ?? "desktop",
        currentStep: null,
        detail: null,
        updatedAt: null,
      };
      tasks.set(taskId, snapshot);
      logs.set(taskId, []);
      shots.set(taskId, []);
      appendEvent(taskId, "status", `started ${snapshot.target} task`);
      return { ...snapshot };
    },
    async pause(taskId) {
      calls.push("pause");
      requireAvailable();
      const next = { ...task(taskId), phase: "paused" };
      tasks.set(taskId, next);
      appendEvent(taskId, "status", "paused");
      return { ...next };
    },
    async stop(taskId) {
      calls.push("stop");
      requireAvailable();
      const next = { ...task(taskId), phase: "stopped" };
      tasks.set(taskId, next);
      appendEvent(taskId, "status", "stopped");
      return { ...next };
    },
    async inject(input) {
      calls.push("inject");
      requireAvailable();
      const snapshot = task(input.taskId);
      appendEvent(input.taskId, "action", `injected: ${input.text}`);
      return { ...snapshot };
    },
    async respond(input) {
      calls.push("respond");
      requireAvailable();
      const snapshot = task(input.taskId);
      const next = {
        ...snapshot,
        phase: input.decision === "approve" ? "running" : "paused",
      };
      tasks.set(input.taskId, next);
      appendEvent(
        input.taskId,
        "status",
        `${input.decision === "approve" ? "approved" : "denied"} ${input.approvalId}`,
      );
      return { ...next };
    },
    async status(taskId) {
      calls.push("status");
      requireAvailable();
      return { ...task(taskId) };
    },
    async events(taskId, eventOptions = {}) {
      calls.push("events");
      requireAvailable();
      task(taskId);
      const after = eventOptions.after ?? -Infinity;
      return (logs.get(taskId) ?? [])
        .filter((event) => event.seq > after)
        .map((event) => ({
          ...event,
          message: redactText(event.message),
          approval: event.approval
            ? {
                ...event.approval,
                action: redactText(event.approval.action),
                summary: redactText(event.approval.summary),
              }
            : null,
        }));
    },
    async screenshots(taskId) {
      calls.push("screenshots");
      requireAvailable();
      task(taskId);
      return (shots.get(taskId) ?? []).map((shot) => ({
        ...shot,
        data: new Uint8Array(shot.data),
      }));
    },
    // Test helpers.
    emitEvent(taskId, kind, message, level = "info") {
      return appendEvent(taskId, kind, message, null, level);
    },
    emitApprovalRequest(taskId, approval) {
      const snapshot = task(taskId);
      tasks.set(taskId, { ...snapshot, phase: "waiting_approval" });
      return appendEvent(taskId, "approval_request", approval.summary, approval, "warn");
    },
    addScreenshot(taskId, shot) {
      const list = shots.get(taskId) ?? [];
      list.push({ ...shot, taskId });
      shots.set(taskId, list);
    },
  };
}
