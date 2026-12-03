import { describe, expect, it } from "vitest";

import type { TraceEntry } from "./controlPlaneContract";
import {
  bundleEntries,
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

  it("tampers a wrapped record inside the document that gets verified", () => {
    const record = {
      id: "trace-1",
      // A stored record's top-level entries are a view of the chain; the signed
      // bytes are in `document`. Only the document is sent for verification.
      entries: [{ reason: "a view of the chain" }],
      document: {
        schemaVersion: "dirgha.lokahi-trace.v1",
        entries: [{ seq: 0, reason: "original", hash: "d".repeat(64) }],
      },
    };
    const tampered = tamperBundle(record);
    expect(tampered).not.toBeNull();
    const signed = tampered?.document.document as {
      entries: Array<{ reason: string }>;
    };
    expect(signed.entries[0]?.reason).toContain("altered after signing");
    // The view beside the document is not the chain: left as it was.
    expect(
      (tampered?.document.entries as Array<{ reason: string }>)[0]?.reason,
    ).toBe("a view of the chain");
    // And the caller's record is untouched.
    expect(record.document.entries[0]?.reason).toBe("original");
  });

  it("finds the entries of a bundle wrapped in a bundle", () => {
    const wrapped = {
      bundle: {
        entries: [{ seq: 0, reason: "original", hash: "e".repeat(64) }],
      },
    };
    expect(bundleEntries(wrapped)).toHaveLength(1);
    const tampered = tamperBundle(wrapped);
    const entries = (tampered?.document.bundle as {
      entries: Array<{ reason: string }>;
    }).entries;
    expect(entries[0]?.reason).toContain("altered after signing");
  });

  it("refuses to tamper a bundle with no entries", () => {
    expect(tamperBundle({ entries: [] })).toBeNull();
  });

  it("says a record has nothing to tamper when no entries exist anywhere", () => {
    // The reachable paste that used to click through silently.
    expect(tamperBundle({ document: { verdict: "ALLOW" } })).toBeNull();
    expect(tamperBundle({ id: "trace-1", document: {} })).toBeNull();
    expect(bundleEntries({ document: { verdict: "ALLOW" } })).toBeNull();
  });
});
