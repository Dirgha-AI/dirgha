/**
 * Offline tests for governed tool receipt capture.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { describe, expect, it } from "vitest";
import { receiptIdForToolCall, receiptInputsFromMetadata } from "../capture.js";

const DIGEST = `sha256:${"a".repeat(64)}`;

function metadata() {
  return {
    receiptInputs: {
      actionId: "act_1",
      actionDigest: DIGEST,
      decision: "ALLOW",
      reasonCode: "MODULES_ALLOW",
      policy: { id: "test/1", digest: DIGEST },
      approvals: [],
      obligations: [],
      evidenceRefs: [],
      outcomeRef: null,
      issuedAt: "2026-12-08T00:00:00Z",
    },
  };
}

describe("receipt capture", () => {
  it("creates a stable receipt id for a session and tool call", () => {
    expect(receiptIdForToolCall("ses_1", "call_1")).toBe(receiptIdForToolCall("ses_1", "call_1"));
    expect(receiptIdForToolCall("ses_1", "call_1")).not.toBe(receiptIdForToolCall("ses_1", "call_2"));
  });

  it("extracts valid canonical receipt inputs", () => {
    expect(receiptInputsFromMetadata(metadata(), "dr_1")).toMatchObject({
      receiptId: "dr_1",
      actionId: "act_1",
      decision: "ALLOW",
    });
  });

  it("ignores missing or malformed metadata", () => {
    expect(receiptInputsFromMetadata(undefined, "dr_1")).toBeNull();
    expect(receiptInputsFromMetadata({}, "dr_1")).toBeNull();
    expect(receiptInputsFromMetadata({ receiptInputs: { ...metadata().receiptInputs, actionDigest: "bad" } }, "dr_1")).toBeNull();
    expect(receiptInputsFromMetadata({ receiptInputs: { ...metadata().receiptInputs, decision: "MAYBE" } }, "dr_1")).toBeNull();
  });
});
