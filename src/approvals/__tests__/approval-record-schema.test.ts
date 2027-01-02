/**
 * dirgha.approval-record/v1 — the cross-product approval record contract.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  APPROVAL_KINDS,
  APPROVAL_REQUESTER_KINDS,
  APPROVAL_RISK_LEVELS,
  APPROVAL_STATUSES,
  buildApprovalRecord,
} from "../model.js";
import {
  APPROVAL_RECORD_SCHEMA_FILE,
  APPROVAL_RECORD_SCHEMA_ID,
  approvalRecordViolations,
} from "../approval-record-schema.js";

const NOW = new Date("2027-01-02T00:00:00.000Z");

const RECORD = buildApprovalRecord(
  {
    id: "apr_1",
    workspaceId: "wsp_test",
    kind: "tool_action",
    requester: { id: "agent-1", kind: "agent", label: "Build agent" },
    action: { tool: "shell", action: "exec", target: "prod-host", input: { command: "deploy" } },
    resource: { summary: "Deploy release", diffRef: null, contextRef: null },
    riskLevel: "high",
    ttlSeconds: 45,
  },
  NOW,
);

describe("dirgha.approval-record/v1", () => {
  it("keeps the schema file and the validator on the same required fields", () => {
    const schema = JSON.parse(readFileSync(join(process.cwd(), APPROVAL_RECORD_SCHEMA_FILE), "utf8"));
    expect(APPROVAL_RECORD_SCHEMA_ID).toBe("dirgha.approval-record/v1");
    expect(schema.properties.schema.const).toBe("dirgha.approval/v1");
    expect(schema.required).toEqual([
      "schema", "id", "workspaceId", "kind", "requester", "action", "resource",
      "riskLevel", "stepUp", "ttlSeconds", "createdAt", "expiresAt", "status",
      "decision", "cancelled", "auditRef", "receiptRef",
    ]);
  });

  it("accepts a real record built by the store model", () => {
    expect(approvalRecordViolations(RECORD)).toEqual([]);
    expect(RECORD.status).toBe("pending");
    expect(RECORD.decision).toBeNull();
    expect(RECORD.expiresAt > RECORD.createdAt).toBe(true);
  });

  it("accepts a quorum record and rejects an impossible quorum", () => {
    expect(approvalRecordViolations({ ...RECORD, quorum: { m: 2, n: 3 }, votes: [] })).toEqual([]);
    expect(approvalRecordViolations({ ...RECORD, quorum: { m: 3, n: 2 } })).toContain("invalid_quorum:n_must_be_integer>=m");
    expect(approvalRecordViolations({ ...RECORD, quorum: { m: 0, n: 1 } })).toContain("invalid_quorum:m_must_be_integer>=1");
  });

  it("rejects a record with an unknown kind, a bad status or a missing action field", () => {
    expect(approvalRecordViolations({ ...RECORD, kind: "teleport" })).toContain("kind is not a known approval kind");
    expect(approvalRecordViolations({ ...RECORD, status: "maybe" })).toContain("status is invalid");
    expect(approvalRecordViolations({ ...RECORD, action: { tool: "shell" } })).toContain(
      "action must be {tool, action, target, inputDigest}",
    );
    expect(approvalRecordViolations({ ...RECORD, ttlSeconds: 0 })).toContain("ttlSeconds must be an integer between 1 and 3600");
  });

  it("rejects values the schema rejects (types, not just presence)", () => {
    expect(approvalRecordViolations({ ...RECORD, auditRef: 42 })).toContain("auditRef must be a string or null");
    expect(approvalRecordViolations({ ...RECORD, receiptRef: {} })).toContain("receiptRef must be a string or null");
    expect(approvalRecordViolations({ ...RECORD, stepUp: { required: false, methods: [1] } })).toContain(
      "stepUp.methods must be strings",
    );
    expect(approvalRecordViolations({ ...RECORD, requester: { ...RECORD.requester, label: 9 } })).toContain(
      "requester.label must be a string",
    );
    expect(approvalRecordViolations({ ...RECORD, votes: [1] })).toContain("votes must be an array of objects");
  });

  it("keeps the schema enums equal to the model constants", () => {
    const schema = JSON.parse(readFileSync(join(process.cwd(), APPROVAL_RECORD_SCHEMA_FILE), "utf8"));
    expect(schema.properties.kind.enum).toEqual([...APPROVAL_KINDS]);
    expect(schema.properties.status.enum).toEqual([...APPROVAL_STATUSES]);
    expect(schema.properties.riskLevel.enum).toEqual([...APPROVAL_RISK_LEVELS]);
    expect(schema.properties.requester.properties.kind.enum).toEqual([...APPROVAL_REQUESTER_KINDS]);
  });

  it("rejects a partially filled decision", () => {
    expect(
      approvalRecordViolations({
        ...RECORD,
        decision: {
          outcome: "approve",
          decidedBy: "human-1",
          decidedAt: NOW.toISOString(),
          reason: null,
          idempotencyKey: "k",
          stepUp: null,
          signature: null,
        },
      }),
    ).toEqual([]);
    expect(approvalRecordViolations({ ...RECORD, decision: { outcome: "approve" } })).toContain(
      "decision must be null or a complete {outcome: approve|deny, decidedBy, decidedAt, idempotencyKey}",
    );
    expect(approvalRecordViolations({ ...RECORD, decision: { outcome: "maybe" } })).toContain(
      "decision must be null or a complete {outcome: approve|deny, decidedBy, decidedAt, idempotencyKey}",
    );
  });

  it("enforces the ttl upper bound and the nested required members", () => {
    expect(approvalRecordViolations({ ...RECORD, ttlSeconds: 3601 })).toContain("ttlSeconds must be an integer between 1 and 3600");
    expect(approvalRecordViolations({ ...RECORD, ttlSeconds: 3600 })).toEqual([]);
    expect(approvalRecordViolations({ ...RECORD, resource: { summary: "x" } })).toContain(
      "resource must be {summary, diffRef: string|null, contextRef: string|null}",
    );
    expect(
      approvalRecordViolations({
        ...RECORD,
        decision: { outcome: "approve", decidedBy: "h", decidedAt: NOW.toISOString(), idempotencyKey: "k" },
      }),
    ).toContain("decision.reason must be present as a string or null");
    expect(
      approvalRecordViolations({
        ...RECORD,
        cancelled: { cancelledBy: "h", cancelledAt: NOW.toISOString(), idempotencyKey: "k" },
      }),
    ).toContain("cancelled must be null or {cancelledBy, cancelledAt, reason: string|null, idempotencyKey}");
  });
});
