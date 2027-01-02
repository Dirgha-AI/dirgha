/**
 * Deterministic multi-agent root-cause analysis over a causal trace
 * (docs/CAUSAL-TRACE-PROTOCOL.md). Walks parentEventId lineage backwards from
 * the failed event, then scans root-to-failure for the earliest divergence:
 * memory poison, tool schema mismatch, prompt drift, delegation violation or
 * external error. Zero LLM calls, timers or randomness.
 */

import type { CausalTraceEvent } from "./causal-trace-store.js";

export type RootCauseCategory = "prompt_drift" | "tool_schema_mismatch" | "memory_poison" | "delegation_violation" | "external_error";

export interface Diagnosis {
  traceId: string; failedEventId: string; rootCauseEventId: string;
  category: RootCauseCategory; causalChain: string[]; affectedAgents: string[]; explanation: string;
}

interface Divergence { event: CausalTraceEvent; category: RootCauseCategory; reason: string; }

function findFirstDivergence(chain: readonly CausalTraceEvent[]): Divergence | undefined {
  const promptBaseline = new Map<string, string>();
  const toolBaseline = new Map<string, string>();
  const memoryBaseline = new Map<string, string>();
  const issuedToken = new Map<string, string>();

  for (const event of chain) {
    if (event.delegationTokenHash !== null) {
      const expected = issuedToken.get(event.agentId);
      if (expected !== undefined && event.delegationTokenHash !== expected) {
        return { event, category: "delegation_violation", reason: `agent ${event.agentId} used a token other than the token issued to it` };
      }
    }
    if (event.kind === "handoff") {
      if (!event.targetAgentId || !event.delegationTokenHash) {
        return { event, category: "delegation_violation", reason: "handoff is missing a target agent or delegation token hash" };
      }
      issuedToken.set(event.targetAgentId, event.delegationTokenHash);
    }
    if (event.kind === "prompt" && event.promptSha256 !== undefined) {
      const baseline = promptBaseline.get(event.agentId);
      if (baseline === undefined) promptBaseline.set(event.agentId, event.promptSha256);
      else if (baseline !== event.promptSha256) {
        return { event, category: "prompt_drift", reason: `prompt hash for ${event.agentId} changed from its baseline` };
      }
    }
    if ((event.kind === "tool_call" || event.kind === "tool_result") && event.toolName !== undefined && event.toolSchemaSha256 !== undefined) {
      const baseline = toolBaseline.get(event.toolName);
      if (baseline === undefined) toolBaseline.set(event.toolName, event.toolSchemaSha256);
      else if (baseline !== event.toolSchemaSha256) {
        return { event, category: "tool_schema_mismatch", reason: `tool schema for ${event.toolName} changed from its baseline` };
      }
    }
    if (event.kind === "memory_write" && event.memoryKey !== undefined) {
      const baseline = memoryBaseline.get(event.memoryKey);
      if (baseline === undefined) memoryBaseline.set(event.memoryKey, event.payloadSha256);
      else if (baseline !== event.payloadSha256) {
        return { event, category: "memory_poison", reason: `memory key ${event.memoryKey} was rewritten with a different payload hash` };
      }
    }
    if (event.kind === "error") {
      return { event, category: "external_error", reason: `error event ${event.eventId} is the earliest recorded failure` };
    }
  }
  return undefined;
}

export function diagnoseFailure(events: readonly CausalTraceEvent[], failedEventId: string): Diagnosis {
  const failed = events.find((event) => event.eventId === failedEventId);
  if (failed === undefined) throw new Error(`failed event not found: ${failedEventId}`);
  const traceEvents = events.filter((event) => event.traceId === failed.traceId);
  const byId = new Map<string, CausalTraceEvent>();
  const children = new Map<string, CausalTraceEvent[]>();
  for (const event of traceEvents) {
    byId.set(event.eventId, event);
    if (event.parentEventId !== null) {
      const list = children.get(event.parentEventId) ?? [];
      list.push(event);
      children.set(event.parentEventId, list);
    }
  }

  const reverseChain: CausalTraceEvent[] = [];
  const lineageSeen = new Set<string>();
  let cursor: CausalTraceEvent | undefined = failed;
  while (cursor !== undefined) {
    if (lineageSeen.has(cursor.eventId)) throw new Error(`cycle in causal lineage at ${cursor.eventId}`);
    lineageSeen.add(cursor.eventId);
    reverseChain.push(cursor);
    if (cursor.parentEventId === null) break;
    const parent = byId.get(cursor.parentEventId);
    if (parent === undefined) throw new Error(`broken causal lineage: parent ${cursor.parentEventId} of ${cursor.eventId} is missing`);
    cursor = parent;
  }
  const chain = reverseChain.reverse();
  const divergence = findFirstDivergence(chain);
  const rootCause = divergence?.event ?? failed;
  const category: RootCauseCategory = divergence?.category ?? "external_error";
  const reason = divergence?.reason ?? `no upstream divergence detected; ${failed.eventId} treated as external_error`;
  const rootIndex = chain.indexOf(rootCause);
  const causalChain = chain.slice(rootIndex >= 0 ? rootIndex : chain.length - 1).map((event) => event.eventId);

  const descendants: CausalTraceEvent[] = [];
  const visited = new Set<string>();
  const queue: CausalTraceEvent[] = [rootCause];
  while (queue.length > 0) {
    const current = queue.shift() as CausalTraceEvent;
    if (visited.has(current.eventId)) continue;
    visited.add(current.eventId);
    descendants.push(current);
    for (const child of children.get(current.eventId) ?? []) queue.push(child);
  }
  descendants.sort((a, b) => a.seq - b.seq);
  const affectedAgents = [...new Set(descendants.map((event) => event.agentId))];

  return {
    traceId: failed.traceId, failedEventId, rootCauseEventId: rootCause.eventId, category,
    causalChain, affectedAgents,
    explanation: `${category} at ${rootCause.eventId}: ${reason}`,
  };
}
