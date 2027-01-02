import { describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CausalTraceStore, sha256Hex, verifyTraceChain,
  type CausalEventKind, type CausalEventInput,
} from "../causal-trace-store.js";
import { diagnoseFailure } from "../diagnose.js";

describe("unbounded causal trace store", () => {
  it("keeps all 10,000 events, verifies offline, fails closed on 1-byte tamper and pinpoints step-12 memory poison behind step-50", () => {
    const dir = mkdtempSync(join(tmpdir(), "dirgha-causal-trace-"));
    try {
      const store = new CausalTraceStore({ dir, segmentBytes: 64 * 1024 });
      const traceId = "trace-lightspeed-10k";
      const agents = Array.from({ length: 10 }, (_, index) => `agent-${index + 1}`);
      const schemaHash = sha256Hex("deploy-schema-v1");
      const promptHash = sha256Hex("system-prompt-v1");
      const tokenHashes = new Map(agents.map((agent) => [agent, sha256Hex(`grant:${agent}`)]));

      for (let step = 1; step <= 10_000; step += 1) {
        const agentId = agents[(step - 1) % agents.length] as string;
        const kind: CausalEventKind = step % 2 === 0 ? "tool_call" : "tool_result";
        const input: CausalEventInput = {
          traceId, eventId: `step-${step}`,
          parentEventId: step === 1 ? null : `step-${step - 1}`,
          agentId, delegationTokenHash: tokenHashes.get(agentId) as string, kind,
          payload: `${kind}:${step}`,
        };
        if (step === 2) {
          input.kind = "memory_write"; input.memoryKey = "shared.policy"; input.payload = "policy:v1";
        } else if (step === 3) {
          input.kind = "prompt"; input.promptSha256 = promptHash; input.payload = `prompt:${promptHash}`;
        } else if (step === 12) {
          input.kind = "memory_write"; input.memoryKey = "shared.policy"; input.payload = "policy:v2-poisoned";
        } else if (step === 50) {
          input.kind = "error"; input.payload = "step-50 failure propagated across all 10 agents";
        } else if (kind === "tool_call") {
          input.toolName = "deploy"; input.toolSchemaSha256 = schemaHash;
        }
        store.append(input);
      }

      expect(store.count(traceId)).toBe(10_000);
      const events = store.readEvents(traceId);
      expect(events).toHaveLength(10_000);
      expect(events[0]?.seq).toBe(1);
      expect(events.at(-1)?.seq).toBe(10_000);
      expect(new Set(events.map((event) => event.eventId)).size).toBe(10_000);
      expect(store.segments(traceId).length).toBeGreaterThan(1);

      store.close();
      const verified = verifyTraceChain(dir, traceId);
      expect(verified.ok).toBe(true);
      expect(verified.verifiedEvents).toBe(10_000);
      expect(verified.errors).toEqual([]);
      expect(verified.traces).toEqual([traceId]);

      const diagnosis = diagnoseFailure(events, "step-50");
      expect(diagnosis.rootCauseEventId).toBe("step-12");
      expect(diagnosis.category).toBe("memory_poison");
      expect(diagnosis.causalChain[0]).toBe("step-12");
      expect(diagnosis.causalChain.at(-1)).toBe("step-50");
      expect(diagnosis.affectedAgents).toHaveLength(10);
      expect(new Set(diagnosis.affectedAgents)).toEqual(new Set(agents));
      expect(diagnoseFailure(events, "step-50")).toEqual(diagnosis);

      const tamperedSegment = store.segments(traceId)
        .find((file) => readFileSync(file, "utf8").includes('"eventId":"step-2500"'));
      expect(tamperedSegment).toBeDefined();
      const original = readFileSync(tamperedSegment as string, "utf8");
      const changed = original.replace('"eventId":"step-2500"', '"eventId":"step-2501"');
      expect(changed.length).toBe(original.length);
      expect(changed).not.toBe(original);
      writeFileSync(tamperedSegment as string, changed, "utf8");

      const tampered = verifyTraceChain(dir, traceId);
      expect(tampered.ok).toBe(false);
      expect(tampered.errors.length).toBeGreaterThan(0);
      expect(tampered.errors.join("\n")).toContain("merkleHash mismatch");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("classifies tool schema mismatch, prompt drift, delegation violation and external error deterministically", () => {
    const dir = mkdtempSync(join(tmpdir(), "dirgha-causal-trace-cats-"));
    try {
      const store = new CausalTraceStore({ dir });
      const schemaA = sha256Hex("schema-a");
      const schemaB = sha256Hex("schema-b");
      const tokenA = sha256Hex("token-a");
      const tokenB = sha256Hex("token-b");

      store.append({ traceId: "tool", eventId: "tool-1", parentEventId: null, agentId: "agent-a", kind: "tool_call", toolName: "deploy", toolSchemaSha256: schemaA, payload: "call-1" });
      store.append({ traceId: "tool", eventId: "tool-2", parentEventId: "tool-1", agentId: "agent-a", kind: "tool_call", toolName: "deploy", toolSchemaSha256: schemaB, payload: "call-2" });
      store.append({ traceId: "tool", eventId: "tool-3", parentEventId: "tool-2", agentId: "agent-a", kind: "error", payload: "boom" });
      expect(diagnoseFailure(store.readEvents("tool"), "tool-3")).toMatchObject({ rootCauseEventId: "tool-2", category: "tool_schema_mismatch" });

      store.append({ traceId: "prompt", eventId: "p-1", parentEventId: null, agentId: "agent-a", kind: "prompt", promptSha256: schemaA, payload: "p1" });
      store.append({ traceId: "prompt", eventId: "p-2", parentEventId: "p-1", agentId: "agent-a", kind: "prompt", promptSha256: schemaB, payload: "p2" });
      store.append({ traceId: "prompt", eventId: "p-3", parentEventId: "p-2", agentId: "agent-a", kind: "error", payload: "boom" });
      expect(diagnoseFailure(store.readEvents("prompt"), "p-3")).toMatchObject({ rootCauseEventId: "p-2", category: "prompt_drift" });

      store.append({ traceId: "delegation", eventId: "h-1", parentEventId: null, agentId: "agent-a", kind: "handoff", targetAgentId: "agent-b", delegationTokenHash: tokenA, payload: "handoff" });
      store.append({ traceId: "delegation", eventId: "h-2", parentEventId: "h-1", agentId: "agent-b", delegationTokenHash: tokenB, kind: "tool_call", payload: "call" });
      store.append({ traceId: "delegation", eventId: "h-3", parentEventId: "h-2", agentId: "agent-b", delegationTokenHash: tokenB, kind: "error", payload: "boom" });
      expect(diagnoseFailure(store.readEvents("delegation"), "h-3")).toMatchObject({ rootCauseEventId: "h-2", category: "delegation_violation" });

      store.append({ traceId: "external", eventId: "e-1", parentEventId: null, agentId: "agent-a", kind: "tool_call", payload: "ok" });
      store.append({ traceId: "external", eventId: "e-2", parentEventId: "e-1", agentId: "agent-a", kind: "error", payload: "upstream 503" });
      expect(diagnoseFailure(store.readEvents("external"), "e-2")).toMatchObject({ rootCauseEventId: "e-2", category: "external_error" });
      store.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
