import { describe, expect, it } from "vitest";

import type { TraceEntry } from "./controlPlaneContract";
import {
  entryArguments,
  entryFacts,
  entryFileChanges,
  entryTool,
  shortHash,
  tamperBundle,
  verdictTone,
} from "./tracePresentation";

function entry(detail: Record<string, unknown> | null): TraceEntry {
  return {
    seq: 0,
    ts: "2026-11-30T07:00:00.000Z",
    kind: "policy_decision",
    subject: "bash git push",
    verdict: "ESCALATE",
    reason: "sensitive push",
    detail,
    prevHash: "GENESIS",
    hash: "b".repeat(64),
  };
}

describe("tracePresentation", () => {
  it("tones each verdict for the chain marker", () => {
    expect(verdictTone("ALLOW")).toBe("allow");
    expect(verdictTone("APPROVED")).toBe("allow");
    expect(verdictTone("REFUSE")).toBe("refuse");
    expect(verdictTone("ESCALATE")).toBe("escalate");
    expect(verdictTone("INFO")).toBe("neutral");
  });

  it("shortens a hash without hiding both ends", () => {
    expect(shortHash("a".repeat(64))).toBe(`${"a".repeat(8)}…${"a".repeat(4)}`);
    expect(shortHash("")).toBe("—");
  });

  it("reads the tool and arguments an entry actually carries", () => {
    const withTool = entry({ tool: "bash", arguments: { command: "git push" }, rule: "s2-push" });
    expect(entryTool(withTool)).toBe("bash");
    expect(entryArguments(withTool)).toEqual({ command: "git push" });
    expect(entryFacts(withTool)).toEqual([{ label: "rule", value: "s2-push" }]);
  });

  it("invents nothing when an entry has no tool block", () => {
    expect(entryTool(entry(null))).toBeNull();
    expect(entryArguments(entry({ rule: "x" }))).toBeUndefined();
  });

  it("reads file changes only when they are present and well formed", () => {
    const changes = entryFileChanges(
      entry({
        fileChanges: [
          { path: "src/a.ts", before: "a", after: "b" },
          { path: "broken" },
        ],
      }),
    );
    expect(changes).toEqual([{ path: "src/a.ts", before: "a", after: "b" }, { path: "broken", before: "", after: "" }]);
    expect(entryFileChanges(entry({ rule: "x" }))).toEqual([]);
  });

  it("mutates a copy of the bundle and leaves the original alone", () => {
    const document = {
      schemaVersion: "dirgha.lokahi-trace.v1",
      entries: [{ seq: 0, reason: "original", hash: "c".repeat(64) }],
    };
    const tampered = tamperBundle(document);
    expect(tampered?.entryIndex).toBe(0);
    expect(tampered?.before).toBe("original");
    expect((tampered?.document.entries as Array<{ reason: string }>)[0]?.reason).toContain(
      "altered after signing",
    );
    expect((document.entries[0] as { reason: string }).reason).toBe("original");
  });

  it("refuses to tamper a bundle with no entries", () => {
    expect(tamperBundle({ entries: [] })).toBeNull();
  });
});
