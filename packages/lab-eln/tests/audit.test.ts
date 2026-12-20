import { describe, expect, it } from "vitest";
import { exportAuditLog, type AuditEntry } from "../../lab-ops/src/index.js";
import {
  ELN_AUDIT_GENESIS_SHA256,
  ElnError,
  ElnStore,
  exportElnAudit,
  verifyElnAuditExport,
  verifyElnAuditTrail,
  type ElnActor,
  type ElnAuditEvent,
  type ElnErrorCode,
} from "../src/index.js";

const AUTHOR: ElnActor = { actor_id: "alice", roles: ["author"] };
const REVIEWER: ElnActor = { actor_id: "bob", roles: ["reviewer"] };
const APPROVER: ElnActor = { actor_id: "carol", roles: ["approver"] };

function makeClock(): () => string {
  let tick = 0;
  return () => new Date(Date.UTC(2026, 11, 19, 13, 0, tick++)).toISOString();
}

function expectCode(action: () => unknown, code: ElnErrorCode): void {
  try {
    action();
  } catch (error) {
    expect(error).toBeInstanceOf(ElnError);
    expect((error as ElnError).code).toBe(code);
    return;
  }
  throw new Error(`Expected ${code}`);
}

function populatedStore(): ElnStore {
  const store = new ElnStore({ clock: makeClock() });
  store.createRecord({
    record_id: "exp-1",
    kind: "experiment",
    title: "Assay record",
    actor: AUTHOR,
    reason: "initial entry",
    content: { sample_id: "sample-1", value: 42 },
  });
  store.sign("exp-1", { actor: AUTHOR, meaning: "authored", components: ["a1", "a2"], reason: "submit" });
  store.sign("exp-1", { actor: REVIEWER, meaning: "reviewed", components: ["b1", "b2"], reason: "reviewed" });
  store.sign("exp-1", { actor: APPROVER, meaning: "approved", components: ["c1", "c2"], reason: "approved" });
  store.registerSample({ sample_id: "sample-1", actor: AUTHOR, reason: "registered", location: "freezer-1" });
  store.transferCustody("sample-1", { actor: AUTHOR, to_custodian: "bob", reason: "handoff" });
  return store;
}

function linesOf(jsonl: string): string[] {
  return jsonl.length === 0 ? [] : jsonl.replace(/\n$/, "").split("\n");
}

describe("ELN audit trail", () => {
  it("records immutable actor/reason/time events and exports a verifiable chain", () => {
    const store = populatedStore();
    const events = store.auditTrail();
    expect(events.length).toBe(6);
    expect(events[0]?.prev_hash).toBe(ELN_AUDIT_GENESIS_SHA256);
    for (const event of events) {
      expect(event.actor_id).toBeTruthy();
      expect(event.reason).toBeTruthy();
      expect(Date.parse(event.ts)).not.toBeNaN();
      expect(Object.isFrozen(event)).toBe(true);
    }
    expect(verifyElnAuditTrail(events)).toEqual({ valid: true, errors: [] });

    const exported = exportElnAudit(events, { exported_at: "2026-12-19T13:10:00.000Z", tenant_id: "tenant-a", allowUnsigned: true });
    expect(exported.manifest.entries).toBe(6);
    expect(exported.manifest.tenant_id).toBe("tenant-a");
    expect(verifyElnAuditExport(exported.jsonl, exported.manifest, { allowUnsigned: true })).toEqual({ valid: true, errors: [] });
    const parsed = linesOf(exported.jsonl).map((line) => JSON.parse(line) as ElnAuditEvent);
    expect(parsed.map((event) => event.action)).toEqual([
      "record.created",
      "record.signed",
      "record.signed",
      "record.signed",
      "sample.registered",
      "sample.custody_transferred",
    ]);
  });

  it("detects tampered, reordered, truncated and manifest-altered exports", () => {
    const exported = exportElnAudit(populatedStore().auditTrail(), { allowUnsigned: true });
    const lines = linesOf(exported.jsonl);

    const tamperedEntry = { ...(JSON.parse(lines[0]!) as Record<string, unknown>), reason: "forged reason" };
    const tamperedJsonl = [`${JSON.stringify(tamperedEntry)}`, ...lines.slice(1)].join("\n") + "\n";
    const tamperedVerdict = verifyElnAuditExport(tamperedJsonl, exported.manifest, { allowUnsigned: true });
    expect(tamperedVerdict.valid).toBe(false);

    // Even a consistent outer manifest regenerated over tampered entries fails
    // the internal ELN audit hash chain.
    const outerRewritten = exportAuditLog(
      [tamperedEntry as unknown as AuditEntry, ...lines.slice(1).map((line) => JSON.parse(line) as AuditEntry)],
      { allowUnsigned: true },
    );
    const rewrittenVerdict = verifyElnAuditExport(outerRewritten.jsonl, outerRewritten.manifest, { allowUnsigned: true });
    expect(rewrittenVerdict.valid).toBe(false);
    expect(rewrittenVerdict.errors.join(" ")).toContain("hash");

    const reordered = `${lines[1]}\n${lines[0]}\n${lines.slice(2).join("\n")}\n`;
    expect(verifyElnAuditExport(reordered, exported.manifest, { allowUnsigned: true }).valid).toBe(false);

    const truncated = `${lines.slice(0, 2).join("\n")}\n`;
    expect(verifyElnAuditExport(truncated, exported.manifest, { allowUnsigned: true }).valid).toBe(false);

    const badManifest = { ...exported.manifest, head_sha256: "f".repeat(64) };
    expect(verifyElnAuditExport(exported.jsonl, badManifest, { allowUnsigned: true }).valid).toBe(false);
    expect(verifyElnAuditExport(exported.jsonl, null as unknown as typeof exported.manifest, { allowUnsigned: true }).valid).toBe(false);
  });

  it("rejects events missing actor, reason, time or a valid chain", () => {
    const events = populatedStore().auditTrail();
    const missingReason = events.map((event, index) => (index === 2 ? { ...event, reason: "" } : event));
    expect(verifyElnAuditTrail(missingReason).valid).toBe(false);
    expectCode(() => exportElnAudit(missingReason), "INVALID_EXPORT");

    const missingActor = events.map((event, index) => (index === 1 ? { ...event, actor_id: "" } : event));
    expect(verifyElnAuditTrail(missingActor).errors.join(" ")).toContain("actor_id");

    const badTime = events.map((event, index) => (index === 1 ? { ...event, ts: "yesterday" } : event));
    expect(verifyElnAuditTrail(badTime).errors.join(" ")).toContain("ts");

    // A chain entry whose reason is missing is rejected even when the outer
    // lab-ops manifest is regenerated consistently.
    const outer = exportAuditLog([{ ...events[0], reason: "" } as unknown as AuditEntry], { allowUnsigned: true });
    expect(verifyElnAuditExport(outer.jsonl, outer.manifest, { allowUnsigned: true }).valid).toBe(false);
  });
});
