export const WORKSPACE = "/workspace/dirgha";
export const NOW = "2026-12-20T04:00:00Z";
export const FAKE_MODELS = ["fake-fast", "fake-reasoner"];
export const MAIN_PROMPT = "Summarize the release checklist";
export const MAIN_REPLY = "Implemented the capture harness with a deterministic runtime.";
export const SCENARIOS = ["cold-start", "model-switch", "file-drop", "approval-drawer", "diff-view", "transcript-export", "update-toggle", "session-sidebar", "subagent-tree", "export-json"];

const makeThread = (id, title, extra = {}) => ({ id, projectId: "project-dirgha", parentThreadId: null, title, mode: "code", status: "idle", model: "fake-fast", connectionId: "local-fake", reasoningEffort: null, contextWindow: null, accessPresetOverride: null, workspacePath: WORKSPACE, worktreePath: null, createdAt: NOW, updatedAt: NOW, archivedAt: null, ...extra });
const makeTurn = (id, threadId, ordinal, prompt, status = "completed") => ({ id, threadId, ordinal, prompt, status, stopReason: status === "completed" ? "completed" : null, errorCode: null, errorMessage: null, startedAt: NOW, completedAt: status === "completed" ? NOW : null });
const makeItem = (id, threadId, turnId, ordinal, kind, summary, payload, status = "completed") => ({ id, threadId, turnId, ordinal, kind, status, summary, payload, createdAt: NOW, updatedAt: NOW });
const ev = (sequence, type, threadId, payload, extra = {}) => ({ eventId: `${threadId}-${sequence}`, sequence, type, threadId, turnId: extra.turnId ?? null, itemId: extra.itemId ?? null, timestamp: NOW, payload });
const turnEvents = (threadId, turnId, ordinal, prompt, reply) => {
  const turn = makeTurn(turnId, threadId, ordinal, prompt);
  const item = makeItem(`item-${turnId}`, threadId, turnId, 1, "assistant_message", reply, { text: reply });
  return [ev(1, "turn.started", threadId, { turn }, { turnId }), ev(2, "item.created", threadId, { item }, { turnId, itemId: item.id })];
};

const mainTurn = makeTurn("turn-main", "thread-main", 1, MAIN_PROMPT);
const mainEvents = [
  ev(1, "turn.started", "thread-main", { turn: mainTurn }, { turnId: mainTurn.id }),
  ev(2, "item.created", "thread-main", { item: makeItem("item-main-answer", "thread-main", "turn-main", 1, "assistant_message", MAIN_REPLY, { text: MAIN_REPLY }) }, { turnId: mainTurn.id, itemId: "item-main-answer" }),
  ev(3, "item.created", "thread-main", { item: makeItem("item-main-command", "thread-main", "turn-main", 2, "command_execution", "node harness/desktop-capture/capture.mjs", { resultPreview: "captured 10 workflows" }) }, { turnId: mainTurn.id, itemId: "item-main-command" }),
];
const approvalTurn = makeTurn("turn-approval", "thread-main", 2, "Clean the build directory before rebuilding.", "waiting_approval");
const approvalItem = makeItem("item-approval", "thread-main", "turn-approval", 1, "approval_request", "rm -rf build", { command: "rm -rf build" }, "pending");
const approval = { id: "approval-rm-build", threadId: "thread-main", turnId: "turn-approval", itemId: "item-approval", category: "destructive", status: "pending", request: { toolName: "shell", reason: "Remove the build directory (rm -rf build)", arguments: { command: "rm -rf build" }, sessionScope: { target: "shell commands" } }, decision: null, requestedAt: NOW, resolvedAt: null };
const approvalEvents = [
  ev(4, "turn.started", "thread-main", { turn: approvalTurn }, { turnId: approvalTurn.id }),
  ev(5, "item.created", "thread-main", { item: approvalItem }, { turnId: approvalTurn.id, itemId: approvalItem.id }),
  ev(6, "approval.requested", "thread-main", { approval }, { turnId: approvalTurn.id, itemId: approvalItem.id }),
];

function diffHunks(tag) {
  return Array.from({ length: 3 }, (_, hunkIndex) => ({
    oldStart: 10 + hunkIndex * 20, oldLines: 12, newStart: 10 + hunkIndex * 20, newLines: 12, heading: `${tag} hunk ${hunkIndex + 1}`,
    lines: Array.from({ length: 12 }, (_, lineIndex) => {
      const kind = lineIndex === 3 ? "addition" : lineIndex === 8 ? "deletion" : "context";
      const label = kind === "addition" ? "capture + added" : kind === "deletion" ? "capture - removed" : "capture context";
      const lineNumber = 10 + hunkIndex * 20 + lineIndex;
      return { kind, text: `  ${tag} hunk ${hunkIndex + 1} line ${lineIndex + 1}: ${label}`, oldLine: kind === "addition" ? null : lineNumber, newLine: kind === "deletion" ? null : lineNumber };
    }),
  }));
}
const DIFFS = [
  { path: "src/app.ts", originalPath: null, status: "modified", binary: false, additions: 3, deletions: 3, revision: "rev-diff-1", hunks: diffHunks("alpha") },
  { path: "desktop/src/App.tsx", originalPath: null, status: "modified", binary: false, additions: 3, deletions: 3, revision: "rev-diff-2", hunks: diffHunks("beta") },
];

export function createScenario(name) {
  if (!SCENARIOS.includes(name)) throw new Error(`Unknown capture scenario: ${name}`);
  const threads = [makeThread("thread-main", "Add desktop capture harness")];
  const eventsByThread = { "thread-main": [...mainEvents] };
  const approvals = [];
  let diffs = [];
  let gitStatus = { repositoryRoot: WORKSPACE, branch: "feat/desktop-capture", upstream: null, ahead: 0, behind: 0, detached: false, entries: [] };
  if (name === "cold-start") { threads.length = 0; delete eventsByThread["thread-main"]; }
  if (name === "approval-drawer") { eventsByThread["thread-main"].push(...approvalEvents); approvals.push(approval); }
  if (name === "diff-view") { diffs = DIFFS; gitStatus = { ...gitStatus, entries: DIFFS.map((file) => ({ path: file.path, originalPath: null, indexStatus: "M", worktreeStatus: "M", kind: "modified" })) }; }
  if (name === "session-sidebar") {
    threads.push(makeThread("thread-second", "Second session"));
    eventsByThread["thread-second"] = turnEvents("thread-second", "turn-second", 1, "Second session prompt", "Reply from the second session.");
  }
  if (name === "subagent-tree") {
    threads.push(makeThread("thread-child", "Subagent: scan fixtures", { parentThreadId: "thread-main", status: "running" }), makeThread("thread-grandchild", "Subagent: verify capture", { parentThreadId: "thread-child", status: "idle" }));
    eventsByThread["thread-child"] = turnEvents("thread-child", "turn-child", 1, "Scan fixtures for console errors", "Child session reply.");
  }
  return { threads, eventsByThread, approvals, diffs, gitStatus, update: { currentVersion: "2.2.10", version: "2.2.11", date: NOW, body: "Capture harness fixture update." } };
}
