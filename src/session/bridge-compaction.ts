/**
 * Seven-bridge-point compaction for durable recovery state.
 * The pinned genesis goal is immutable across generations. Tool output keeps
 * actionable head and tail context: first 2,000 chars + last 500 chars with
 * one truncation marker (tail aligned backwards to a line boundary up to 200
 * chars); short outputs pass through untouched.
 */
export const BRIDGE_COMPACTION_POINTS = [
  "session_open", "job_created", "turn_start", "before_tool", "after_tool", "turn_end", "job_settled",
] as const;
export type BridgeCompactionPoint = (typeof BRIDGE_COMPACTION_POINTS)[number];
export const TOOL_EXCERPT_HEAD_CHARS = 2000;
export const TOOL_EXCERPT_TAIL_CHARS = 500;
export const MAX_RETAINED_ENTRIES = 16;
export const MAX_RETAINED_TOOL_EXCERPTS = 8;
const TAIL_ALIGN_MAX_BACKWARD = 200;

const EVENT_POINTS: Record<string, BridgeCompactionPoint> = {
  agent_start: "session_open", job_created: "job_created", turn_start: "turn_start",
  tool_exec_start: "before_tool", tool_exec_end: "after_tool", turn_end: "turn_end", agent_end: "job_settled",
};

/** Map an agent-loop event (or explicit job_created) to its bridge point. */
export function bridgePointForEvent(eventType: string): BridgeCompactionPoint | null {
  return EVENT_POINTS[eventType] ?? null;
}

export function serializeToolExcerpt(content: string): { text: string; truncated: boolean } {
  if (content.length <= TOOL_EXCERPT_HEAD_CHARS + TOOL_EXCERPT_TAIL_CHARS) return { text: content, truncated: false };
  const rawTailStart = content.length - TOOL_EXCERPT_TAIL_CHARS;
  let tailStart = rawTailStart;
  const newline = content.lastIndexOf("\n", rawTailStart);
  if (newline >= TOOL_EXCERPT_HEAD_CHARS && newline >= rawTailStart - TAIL_ALIGN_MAX_BACKWARD) tailStart = newline + 1;
  const head = content.slice(0, TOOL_EXCERPT_HEAD_CHARS);
  return {
    text: `${head}\n\n[...truncated ${tailStart - TOOL_EXCERPT_HEAD_CHARS} chars...]\n\n${content.slice(tailStart)}`,
    truncated: true,
  };
}

export interface ToolExcerpt { id: string; content: string; truncated: boolean; }
export interface BridgeCompactionState {
  version: 1; point: BridgeCompactionPoint; generation: number; genesisGoal: string; summary: string;
  entries: Array<{ id: string; parentId: string | null; type: string }>; toolExcerpts: ToolExcerpt[];
  droppedEntries: number; truncatedToolExcerpts: number; at: string;
}
export interface BridgeCompactionInput {
  point: BridgeCompactionPoint; genesisGoal: string; previous?: BridgeCompactionState; at?: string;
  entries?: ReadonlyArray<{ id: string; parentId: string | null; type: string }>;
  toolOutputs?: ReadonlyArray<{ id: string; content: string }>;
}

export function compactAtBridgePoint(input: BridgeCompactionInput): BridgeCompactionState {
  if (!BRIDGE_COMPACTION_POINTS.includes(input.point)) {
    throw new Error(`Unknown bridge compaction point: ${String(input.point)}`);
  }
  const previous = input.previous;
  if (previous && previous.genesisGoal !== input.genesisGoal) {
    throw new Error("Pinned genesis goal cannot change across compaction generations");
  }
  const genesisGoal = previous ? previous.genesisGoal : input.genesisGoal;
  const allEntries = input.entries ?? [];
  const entries = allEntries.slice(-MAX_RETAINED_ENTRIES).map(({ id, parentId, type }) => ({ id, parentId, type }));
  const droppedEntries = (previous?.droppedEntries ?? 0) + (allEntries.length - entries.length);

  const excerpts = new Map<string, ToolExcerpt>();
  for (const excerpt of previous?.toolExcerpts ?? []) excerpts.set(excerpt.id, excerpt);
  let truncatedToolExcerpts = previous?.truncatedToolExcerpts ?? 0;
  for (const output of input.toolOutputs ?? []) {
    const bounded = serializeToolExcerpt(output.content);
    if (bounded.truncated && !excerpts.get(output.id)?.truncated) truncatedToolExcerpts += 1;
    excerpts.set(output.id, { id: output.id, content: bounded.text, truncated: bounded.truncated });
  }
  const keptExcerpts = [...excerpts.values()].slice(-MAX_RETAINED_TOOL_EXCERPTS);
  const generation = (previous?.generation ?? 0) + 1;
  return {
    version: 1, point: input.point, generation, genesisGoal,
    summary: `[${input.point}] generation ${generation}: ${entries.length} entries, ${keptExcerpts.length} tool excerpts, genesis goal pinned`,
    entries, toolExcerpts: keptExcerpts, droppedEntries, truncatedToolExcerpts, at: input.at ?? new Date().toISOString(),
  };
}
