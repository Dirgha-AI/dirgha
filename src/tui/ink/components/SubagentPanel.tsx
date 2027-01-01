/**
 * SubagentPanel — Shows running sub-agents and fleet agents, and lets the
 * user jump into a finished sub-agent's child transcript.
 *
 * Monitors the event stream for:
 *   - toolcall_start/end (sub-agent delegation)
 *   - tool_exec_end with `metadata.subSessionId` (the child session to open)
 *   - fleet_agent_start/progress/end (parallel fleet agents)
 *
 * Displays them as a running list above the prompt. With children present:
 * Alt+Down / Alt+Up select a child, Alt+Enter opens its transcript.
 */

import * as React from "react";
import { Box, Text, useInput } from "ink";
import { useTheme } from "../theme-context.js";
import type { EventStream } from "../../../kernel/event-stream.js";
import type { FleetAgentStatus } from "../../../fleet/types.js";

interface RunningSub {
  id: string;
  label: string;
  sub?: boolean; // true = sub-agent, false = fleet agent
  progress?: number;
  status?: FleetAgentStatus;
}

export interface SubagentChild {
  id: string;
  sessionId: string;
  label: string;
}

interface Props {
  events: EventStream;
  /** Open a child (subagent) session transcript. Without it the panel is read-only. */
  onOpenChild?: (sessionId: string) => void;
}

/** Index of the selected child after moving by `delta` (wraps both ways). */
export function cycleChild(selected: number, delta: number, count: number): number {
  if (count <= 0) return 0;
  const current = ((selected % count) + count) % count;
  return (current + delta + count) % count;
}

export function SubagentPanel(props: Props): React.JSX.Element | null {
  const palette = useTheme();
  const [running, setRunning] = React.useState<RunningSub[]>([]);
  const [children, setChildren] = React.useState<SubagentChild[]>([]);
  const [selected, setSelected] = React.useState(0);

  React.useEffect(() => {
    const items = new Map<string, RunningSub>();
    const kids = new Map<string, SubagentChild>();

    const unsub = props.events.subscribe((evt) => {
      if (evt.type === "toolcall_start" && evt.name === "task") {
        items.set(evt.id, { id: evt.id, label: "sub-agent", sub: true });
        setRunning(Array.from(items.values()));
      }
      if (evt.type === "toolcall_end") {
        items.delete(evt.id);
        setRunning(Array.from(items.values()));
      }
      if (evt.type === "tool_exec_end") {
        const subSessionId = evt.metadata?.["subSessionId"];
        if (typeof subSessionId === "string" && subSessionId.length > 0) {
          const label = `sub-agent ${kids.size + 1}`;
          kids.set(evt.id, { id: evt.id, sessionId: subSessionId, label });
          setChildren(Array.from(kids.values()));
        }
      }
      // Fleet agent events (use any cast — FleetEvent is a separate union)
      const f = evt as any;
      if (f.type === "fleet_agent_start") {
        items.set(f.agentId, {
          id: f.agentId,
          label: f.subtask?.title ?? f.agentId,
          sub: false,
          status: "running",
        });
        setRunning(Array.from(items.values()));
      }
      if (f.type === "fleet_agent_progress") {
        const existing = items.get(f.agentId);
        if (existing) {
          existing.status = f.status;
          items.set(f.agentId, existing);
          setRunning(Array.from(items.values()));
        }
      }
      if (f.type === "fleet_agent_end") {
        items.delete(f.agentId);
        setRunning(Array.from(items.values()));
      }
    });

    return () => unsub();
  }, [props.events]);

  useInput(
    (_ch, key) => {
      if (children.length === 0) return;
      if (key.meta && key.downArrow) {
        setSelected((i) => cycleChild(i, 1, children.length));
      } else if (key.meta && key.upArrow) {
        setSelected((i) => cycleChild(i, -1, children.length));
      } else if (key.meta && key.return) {
        const child = children[cycleChild(selected, 0, children.length)];
        if (child && props.onOpenChild) props.onOpenChild(child.sessionId);
      }
    },
    { isActive: children.length > 0 && props.onOpenChild !== undefined },
  );

  if (running.length === 0 && children.length === 0) return null;

  const selectedId = children[cycleChild(selected, 0, children.length)]?.id;

  return (
    <Box flexDirection="column" paddingX={1} marginBottom={0}>
      <Text color={palette.text.secondary}>
        agents ({running.length + children.length})
      </Text>
      {running.map((s) => (
        <Text key={s.id} color={palette.textMuted}>
          {"  "}🔄 {s.label}
        </Text>
      ))}
      {children.map((c) => (
        <Text
          key={`child-${c.id}`}
          color={c.id === selectedId ? palette.text.primary : palette.textMuted}
        >
          {"  "}
          {c.id === selectedId ? "▸" : " "} {c.label} · {c.sessionId}
        </Text>
      ))}
      {children.length > 0 && props.onOpenChild ? (
        <Text color={palette.textMuted} dimColor>
          {"  "}alt+↓/↑ select child · alt+enter open transcript
        </Text>
      ) : null}
    </Box>
  );
}
