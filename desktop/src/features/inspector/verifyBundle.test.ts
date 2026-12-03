import { describe, expect, it } from "vitest";

import {
  bundleEntryCount,
  bundleOverallVerdict,
  bundleVerdicts,
  parseBundle,
} from "./verifyBundle";

function traceDocument(entries: Array<Record<string, unknown>>): Record<string, unknown> {
  return {
    schemaVersion: "dirgha.lokahi-trace.v1",
    traceId: "trace-1",
    entries,
    entryCount: entries.length,
    chainHead: "hash",
    signature: "c2ln",
  };
}

describe("parseBundle", () => {
  it("accepts a bare signed document", () => {
    const parsed = parseBundle(JSON.stringify(traceDocument([])));
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.bundle.wrapped).toBe(false);
    expect(parsed.bundle.document.schemaVersion).toBe("dirgha.lokahi-trace.v1");
  });

  it("accepts a stored record and takes the document and its key", () => {
    const parsed = parseBundle(
      JSON.stringify({
        id: "trace-1",
        publicKeyPem: "-----BEGIN PUBLIC KEY-----\nabc\n-----END PUBLIC KEY-----",
        document: traceDocument([]),
      }),
    );
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.bundle.wrapped).toBe(true);
    expect(parsed.bundle.publicKeyPem).toContain("BEGIN PUBLIC KEY");
  });

  it("names an empty paste rather than guessing", () => {
    expect(parseBundle("   ")).toEqual({
      ok: false,
      error: "Paste a trace bundle, or a trace record containing one.",
    });
  });

  it("reports invalid JSON with the parser's reason", () => {
    const parsed = parseBundle("{ nope");
    expect(parsed.ok).toBe(false);
    if (parsed.ok) return;
    expect(parsed.error.startsWith("That is not JSON:")).toBe(true);
  });

  it("rejects an object that is not a trace", () => {
    const parsed = parseBundle(JSON.stringify({ hello: "world" }));
    expect(parsed.ok).toBe(false);
    if (parsed.ok) return;
    expect(parsed.error).toContain("no `entries` array");
  });

  it("rejects a record whose document is not an object", () => {
    const parsed = parseBundle(JSON.stringify({ document: "text" }));
    expect(parsed.ok).toBe(false);
    if (parsed.ok) return;
    expect(parsed.error).toContain("`document` field is not an object");
  });
});

describe("bundleVerdicts", () => {
  it("counts the decisions a chain records, most restrictive first", () => {
    const counts = bundleVerdicts(
      traceDocument([
        { verdict: "ALLOW" },
        { verdict: "ALLOW" },
        { verdict: "REFUSE" },
        { verdict: "CLAMPED" },
      ]),
    );
    expect(counts).toEqual([
      { label: "REFUSE", tone: "forbidden", count: 1 },
      { label: "CLAMPED", tone: "clamped", count: 1 },
      { label: "ALLOW", tone: "allow", count: 2 },
    ]);
  });

  it("tones a bundle's ESCALATE as a refusal and keeps its word", () => {
    expect(bundleVerdicts(traceDocument([{ verdict: "ESCALATE" }]))).toEqual([
      { label: "ESCALATE", tone: "forbidden", count: 1 },
    ]);
  });

  it("reads a single-decision receipt with no entries", () => {
    const counts = bundleVerdicts({ verdict: "UNMEASURABLE", decision: "indeterminate" });
    expect(counts).toEqual([
      { label: "UNMEASURABLE", tone: "unmeasurable", count: 1 },
    ]);
  });

  it("names no verdict when the bundle records none", () => {
    expect(bundleVerdicts(traceDocument([{ kind: "note" }]))).toEqual([]);
    expect(bundleOverallVerdict(traceDocument([]))).toBeNull();
  });

  it("reports the worst decision as the bundle's overall verdict", () => {
    expect(
      bundleOverallVerdict(
        traceDocument([{ verdict: "ALLOW" }, { verdict: "INDETERMINATE" }]),
      ),
    ).toEqual({ label: "INDETERMINATE", tone: "unmeasurable", count: 1 });
  });

  it("counts entries from the array, not the claim beside it", () => {
    expect(bundleEntryCount(traceDocument([{ verdict: "ALLOW" }]))).toBe(1);
    expect(bundleEntryCount({ entryCount: 7 })).toBe(7);
    expect(bundleEntryCount({})).toBe(0);
  });
});
