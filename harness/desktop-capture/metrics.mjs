export const RESULT_SCHEMA = "dirgha.desktop-capture/v1";
export const VIDEO_FPS = 60;
export const LATENCY_BUDGET_MS = 100;
export const COLD_START_BUDGET_MS = 3000;
export const FRAME_DROP_GAP_MS = 30;

export const WORKFLOWS = [
  { id: "cold-start", title: "Cold start to the first interactive onboarding screen", assertions: ["cold_start_under_3s", "zero_console_errors", "zero_unhandled_rejections"] },
  { id: "model-switch", title: "Switch model in the composer and send a prompt to the fake endpoint", assertions: ["model_switch_applied", "fake_endpoint_received_model", "input_to_paint_under_100ms", "zero_console_errors", "zero_unhandled_rejections"] },
  { id: "file-drop", title: "Attach a workspace file (drop target probe) and send it with the prompt", assertions: ["attachment_chip_visible", "file_drop_handler_present", "fake_endpoint_received_attachment", "input_to_paint_under_100ms", "zero_frame_drops", "zero_console_errors", "zero_unhandled_rejections"] },
  { id: "approval-drawer", title: "Pending destructive approval fires and records a decision", assertions: ["approval_drawer_fires", "approval_decision_recorded", "zero_console_errors", "zero_unhandled_rejections"] },
  { id: "diff-view", title: "Review diff renders hunks and scrolls within the paint budget", assertions: ["diff_renders_hunks", "diff_scrolled", "input_to_paint_under_100ms", "zero_frame_drops", "zero_console_errors", "zero_unhandled_rejections"] },
  { id: "transcript-export", title: "Header Export downloads a valid Markdown transcript", assertions: ["transcript_md_valid", "zero_console_errors", "zero_unhandled_rejections"] },
  { id: "update-toggle", title: "Updates toggle is off by default and opt-in persists across reload", assertions: ["update_toggle_off_by_default", "update_toggle_persists", "zero_console_errors", "zero_unhandled_rejections"] },
  { id: "session-sidebar", title: "Session sidebar lists sessions and switches the conversation", assertions: ["sidebar_lists_sessions", "session_switch_renders", "zero_console_errors", "zero_unhandled_rejections"] },
  { id: "subagent-tree", title: "Subagent tree renders nested children and opens a child session", assertions: ["tree_renders_cleanly", "subagent_click_opens_child", "zero_console_errors", "zero_unhandled_rejections"] },
  { id: "export-json", title: "Command palette exports a valid JSON transcript", assertions: ["transcript_json_valid", "zero_console_errors", "zero_unhandled_rejections"] },
];

const round = (value) => Math.round(value * 100) / 100;
const percentile = (sorted, rank) => sorted[Math.max(0, Math.min(sorted.length - 1, Math.ceil(rank * sorted.length) - 1))];

export function summarizeLatency(samples, thresholdMs = LATENCY_BUDGET_MS) {
  const values = (samples ?? []).map((sample) => (typeof sample === "number" ? sample : sample?.ms)).filter(Number.isFinite).sort((a, b) => a - b);
  if (!values.length) return { count: 0, p50: null, p95: null, max: null, overThreshold: 0, thresholdMs, pass: false };
  const max = values[values.length - 1];
  return { count: values.length, p50: round(percentile(values, 0.5)), p95: round(percentile(values, 0.95)), max: round(max), overThreshold: values.filter((value) => value > thresholdMs).length, thresholdMs, pass: max <= thresholdMs };
}

export function finalizeWorkflow(def, parts) {
  const assertions = { ...(parts.assertions ?? {}) };
  const latency = summarizeLatency(parts.latency ?? []);
  const frameDrops = parts.frameDrops ?? 0;
  const consoleErrors = parts.consoleErrors ?? [];
  const rejections = parts.rejections ?? [];
  const derived = {
    input_to_paint_under_100ms: () => ({ pass: latency.pass, detail: latency }),
    zero_frame_drops: () => ({ pass: frameDrops === 0, detail: { frameDrops, dropGaps: parts.dropGaps ?? [], maxFrameGapMs: Math.round(parts.maxFrameGap ?? 0) } }),
    zero_console_errors: () => ({ pass: consoleErrors.length === 0, detail: consoleErrors }),
    zero_unhandled_rejections: () => ({ pass: rejections.length === 0, detail: rejections }),
  };
  for (const name of def.assertions) if (!(name in assertions)) assertions[name] = derived[name] ? derived[name]() : { pass: false, detail: "assertion not recorded" };
  if (parts.failure) assertions.workflow_completed = { pass: false, detail: parts.failure };
  const pass = !parts.failure && def.assertions.every((name) => assertions[name]?.pass === true);
  return { id: def.id, title: def.title, status: pass ? "pass" : "fail", assertions, latency, frameDrops, consoleErrors, unhandledRejections: rejections, screenshots: parts.screenshots ?? [], startedAt: parts.startedAt ?? null, durationMs: parts.durationMs ?? 0, failure: parts.failure ?? null };
}

export function summarizeRun(workflows) {
  const failed = workflows.filter((workflow) => workflow.status !== "pass");
  return { total: workflows.length, passed: workflows.length - failed.length, failed: failed.length, failedWorkflows: failed.map((workflow) => workflow.id), failedAssertions: failed.flatMap((workflow) => Object.entries(workflow.assertions).filter(([, value]) => !value.pass).map(([name]) => `${workflow.id}:${name}`)) };
}

export function validateResult(result) {
  const problems = [];
  if (result?.schema !== RESULT_SCHEMA) problems.push("schema mismatch");
  if (!Array.isArray(result?.workflows)) return [...problems, "workflows missing"];
  if (result.workflows.length !== WORKFLOWS.length) problems.push(`expected ${WORKFLOWS.length} workflows, got ${result.workflows.length}`);
  for (const workflow of result.workflows) {
    if (workflow.status !== "pass" && workflow.status !== "fail") problems.push(`${workflow.id}: invalid status`);
    if (!workflow.assertions || typeof workflow.assertions !== "object") problems.push(`${workflow.id}: assertions missing`);
    else for (const [name, value] of Object.entries(workflow.assertions)) if (typeof value?.pass !== "boolean") problems.push(`${workflow.id}:${name} is not boolean`);
  }
  if (result?.capture?.video?.fps !== VIDEO_FPS) problems.push(`video fps is not ${VIDEO_FPS}`);
  return problems;
}
