import { describe, expect, it } from "vitest";
import {
  ELN_AUDIT_GENESIS_SHA256,
  ElnError,
  ElnStore,
  permissionsForEln,
  roleCanSignMeaning,
  roleGrantsEln,
  verifyElnRecordSnapshot,
  verifyElnSample,
  verifyElnSignature,
  type ElnActor,
  type ElnErrorCode,
  type ElnRecordSnapshot,
} from "../src/index.js";

const AUTHOR: ElnActor = { actor_id: "alice", roles: ["author"] };
const REVIEWER: ElnActor = { actor_id: "bob", roles: ["reviewer"] };
const APPROVER: ElnActor = { actor_id: "carol", roles: ["approver"] };
const AUTHOR_COMPONENTS = ["alice-password-1", "alice-hardware-token-2"] as const;
const REVIEWER_COMPONENTS = ["bob-password-1", "bob-hardware-token-2"] as const;
const APPROVER_COMPONENTS = ["carol-password-1", "carol-hardware-token-2"] as const;

function makeClock(): () => string {
  let tick = 0;
  return () => new Date(Date.UTC(2026, 11, 19, 12, 0, tick++)).toISOString();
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

function clone<T>(value: T): any {
  return JSON.parse(JSON.stringify(value));
}

function newStore(): ElnStore {
  return new ElnStore({ clock: makeClock() });
}

function draftRecord(store: ElnStore, recordId = "exp-1"): ElnRecordSnapshot {
  return store.createRecord({
    record_id: recordId,
    kind: "experiment",
    title: "Thermostability run",
    actor: AUTHOR,
    reason: "initial entry",
    content: { sample_id: "sample-1", temp_c: 62.4 },
  });
}

function approvedRecord(store: ElnStore, recordId = "exp-1"): ElnRecordSnapshot {
  draftRecord(store, recordId);
  store.sign(recordId, { actor: AUTHOR, meaning: "authored", components: AUTHOR_COMPONENTS, reason: "submit for review" });
  store.sign(recordId, { actor: REVIEWER, meaning: "reviewed", components: REVIEWER_COMPONENTS, reason: "checked calculations" });
  return store.sign(recordId, { actor: APPROVER, meaning: "approved", components: APPROVER_COMPONENTS, reason: "approved for release" }).record;
}

describe("role matrix", () => {
  it("maps author, reviewer and approver to distinct permissions", () => {
    expect(roleGrantsEln("author", "create_record")).toBe(true);
    expect(roleGrantsEln("author", "sign_authorship")).toBe(true);
    expect(roleGrantsEln("author", "sign_review")).toBe(false);
    expect(roleGrantsEln("reviewer", "sign_review")).toBe(true);
    expect(roleGrantsEln("reviewer", "approve_record")).toBe(false);
    expect(roleGrantsEln("approver", "approve_record")).toBe(true);
    expect(roleGrantsEln("approver", "reject_record")).toBe(true);
    expect(roleGrantsEln("approver", "create_record")).toBe(false);
    expect(roleGrantsEln("admin", "approve_record")).toBe(false);
    expect(roleCanSignMeaning("author", "authored")).toBe(true);
    expect(roleCanSignMeaning("reviewer", "approved")).toBe(false);
    expect(roleCanSignMeaning("approver", "rejected")).toBe(true);
    expect(permissionsForEln(["author", "approver"])).toEqual([
      "create_record",
      "add_version",
      "sign_authorship",
      "approve_record",
      "reject_record",
      "manage_custody",
    ]);
    expect(permissionsForEln(["author", "unknown"])).toEqual([]);
  });

  it("denies signing and mutation outside each role", () => {
    const store = newStore();
    draftRecord(store);
    expectCode(() => store.createRecord({
      record_id: "exp-2",
      kind: "experiment",
      title: "No",
      actor: REVIEWER,
      reason: "not allowed",
      content: {},
    }), "ROLE_DENIED");
    expectCode(() => store.createRecord({
      record_id: "exp-2",
      kind: "experiment",
      title: "No",
      actor: { actor_id: "mallory", roles: ["admin"] },
      reason: "not allowed",
      content: {},
    }), "ROLE_DENIED");
    expectCode(() => store.sign("exp-1", {
      actor: AUTHOR,
      meaning: "reviewed",
      components: AUTHOR_COMPONENTS,
      reason: "author cannot review",
    }), "ROLE_DENIED");
    expectCode(() => store.sign("exp-1", {
      actor: REVIEWER,
      meaning: "authored",
      components: REVIEWER_COMPONENTS,
      reason: "reviewer cannot author",
    }), "ROLE_DENIED");
    expectCode(() => store.addVersion("exp-1", { actor: REVIEWER, reason: "no", content: {} }), "ROLE_DENIED");
    expectCode(() => store.registerSample({
      sample_id: "sample-1",
      actor: REVIEWER,
      reason: "no custody permission",
    }), "ROLE_DENIED");
  });

  it("enforces separation of duties even when an actor holds multiple roles", () => {
    const store = newStore();
    draftRecord(store);
    const authorReviewer: ElnActor = { actor_id: "alice", roles: ["author", "reviewer"] };
    store.sign("exp-1", { actor: AUTHOR, meaning: "authored", components: AUTHOR_COMPONENTS, reason: "submit" });
    expectCode(() => store.sign("exp-1", {
      actor: authorReviewer,
      meaning: "reviewed",
      components: AUTHOR_COMPONENTS,
      reason: "self review",
    }), "SEPARATION_OF_DUTIES");
    store.sign("exp-1", { actor: REVIEWER, meaning: "reviewed", components: REVIEWER_COMPONENTS, reason: "reviewed" });
    const authorApprover: ElnActor = { actor_id: "alice", roles: ["author", "approver"] };
    expectCode(() => store.sign("exp-1", {
      actor: authorApprover,
      meaning: "approved",
      components: AUTHOR_COMPONENTS,
      reason: "self approve",
    }), "SEPARATION_OF_DUTIES");
    const reviewerApprover: ElnActor = { actor_id: "bob", roles: ["reviewer", "approver"] };
    expectCode(() => store.sign("exp-1", {
      actor: reviewerApprover,
      meaning: "approved",
      components: REVIEWER_COMPONENTS,
      reason: "same reviewer approves",
    }), "SEPARATION_OF_DUTIES");
  });
});

describe("versioned records and approval states", () => {
  it("creates immutable versions with a hash chain and audit trail", () => {
    const store = newStore();
    const first = draftRecord(store);
    expect(first.status).toBe("draft");
    expect(first.head_version).toBe(1);
    expect(first.versions[0]?.prev_version_sha256).toBeNull();
    expect(Object.isFrozen(first)).toBe(true);
    expect(Object.isFrozen(first.versions[0])).toBe(true);

    const second = store.addVersion("exp-1", {
      actor: AUTHOR,
      reason: "corrected temperature",
      content: { sample_id: "sample-1", temp_c: 63.1 },
    });
    expect(second.head_version).toBe(2);
    expect(second.status).toBe("draft");
    expect(second.versions[1]?.prev_version_sha256).toBe(second.versions[0]?.version_sha256);
    expect(second.versions[1]?.version_sha256).not.toBe(second.versions[0]?.version_sha256);
    expect(store.auditTrail().map((event) => event.action)).toEqual(["record.created", "record.version_added"]);
    expect(store.auditTrail()[0]?.prev_hash).toBe(ELN_AUDIT_GENESIS_SHA256);
    expect(store.verify()).toEqual({ valid: true, errors: [] });
  });

  it("walks draft to in_review to approved and locks approved records", () => {
    const store = newStore();
    const approved = approvedRecord(store);
    expect(approved.status).toBe("approved");
    expect(approved.signatures.map((signature) => signature.meaning)).toEqual(["authored", "reviewed", "approved"]);
    expect(store.verify().valid).toBe(true);
    expectCode(() => store.addVersion("exp-1", { actor: AUTHOR, reason: "amend", content: { temp_c: 70 } }), "INVALID_STATE");
  });

  it("requires review before approval and allows revision after rejection", () => {
    const store = newStore();
    draftRecord(store);
    store.sign("exp-1", { actor: AUTHOR, meaning: "authored", components: AUTHOR_COMPONENTS, reason: "submit" });
    expectCode(() => store.sign("exp-1", {
      actor: APPROVER,
      meaning: "approved",
      components: APPROVER_COMPONENTS,
      reason: "skip review",
    }), "INVALID_STATE");
    store.sign("exp-1", { actor: REVIEWER, meaning: "reviewed", components: REVIEWER_COMPONENTS, reason: "reviewed" });
    const rejected = store.sign("exp-1", {
      actor: APPROVER,
      meaning: "rejected",
      components: APPROVER_COMPONENTS,
      reason: "temperature outside range",
    }).record;
    expect(rejected.status).toBe("rejected");
    const revised = store.addVersion("exp-1", {
      actor: AUTHOR,
      reason: "adjusted protocol",
      content: { sample_id: "sample-1", temp_c: 61.0 },
    });
    expect(revised.status).toBe("draft");
    expect(revised.head_version).toBe(2);
    expect(revised.signatures).toHaveLength(3);
    expect(store.verify().valid).toBe(true);
  });

  it("rejects adding versions while in review and rejects duplicate or stale signatures", () => {
    const store = newStore();
    draftRecord(store);
    store.sign("exp-1", { actor: AUTHOR, meaning: "authored", components: AUTHOR_COMPONENTS, reason: "submit" });
    expectCode(() => store.addVersion("exp-1", { actor: AUTHOR, reason: "mid-review", content: {} }), "INVALID_STATE");
    store.sign("exp-1", { actor: REVIEWER, meaning: "reviewed", components: REVIEWER_COMPONENTS, reason: "reviewed" });
    expectCode(() => store.sign("exp-1", {
      actor: REVIEWER,
      meaning: "reviewed",
      components: REVIEWER_COMPONENTS,
      reason: "duplicate",
    }), "DUPLICATE_SIGNATURE");
    expectCode(() => store.sign("exp-1", {
      actor: APPROVER,
      meaning: "approved",
      components: APPROVER_COMPONENTS,
      reason: "stale version",
      version: 2,
    }), "STALE_VERSION");
    store.sign("exp-1", { actor: APPROVER, meaning: "approved", components: APPROVER_COMPONENTS, reason: "approved" });
    expectCode(() => store.sign("exp-1", {
      actor: APPROVER,
      meaning: "approved",
      components: APPROVER_COMPONENTS,
      reason: "duplicate approval",
    }), "DUPLICATE_SIGNATURE");
  });
});

describe("e-signature ceremony", () => {
  it("requires two distinct non-empty components and never stores plaintext", () => {
    const store = newStore();
    draftRecord(store);
    expectCode(() => store.sign("exp-1", {
      actor: AUTHOR,
      meaning: "authored",
      components: ["only-one"] as unknown as readonly [string, string],
      reason: "bad",
    }), "INVALID_COMPONENTS");
    expectCode(() => store.sign("exp-1", {
      actor: AUTHOR,
      meaning: "authored",
      components: ["", "second"],
      reason: "bad",
    }), "INVALID_COMPONENTS");
    expectCode(() => store.sign("exp-1", {
      actor: AUTHOR,
      meaning: "authored",
      components: ["same-secret", "same-secret"],
      reason: "bad",
    }), "INVALID_COMPONENTS");
    const { signature, record } = store.sign("exp-1", {
      actor: AUTHOR,
      meaning: "authored",
      components: AUTHOR_COMPONENTS,
      reason: "submit",
    });
    expect(signature.component_sha256).toHaveLength(2);
    expect(signature.component_sha256[0]).not.toBe(signature.component_sha256[1]);
    expect(JSON.stringify(signature)).not.toContain(AUTHOR_COMPONENTS[0]);
    expect(JSON.stringify(signature)).not.toContain(AUTHOR_COMPONENTS[1]);
    expect(verifyElnSignature(signature, record, { components: AUTHOR_COMPONENTS })).toEqual({ valid: true, errors: [] });
    expect(verifyElnSignature(signature, record, { components: ["wrong", "components"] }).valid).toBe(false);
    expect(signature.record_hash).toBe(record.versions[0]?.version_sha256);
    expect(signature.roles).toEqual(["author"]);
  });

  it("binds signatures to the record version hash and rejects replay or tampering", () => {
    const store = newStore();
    const approved = approvedRecord(store);
    const signature = approved.signatures[2]!;
    expect(signature.meaning).toBe("approved");
    expect(verifyElnSignature(signature, approved, { components: APPROVER_COMPONENTS }).valid).toBe(true);

    // Replaying a signature onto another record or a different version fails.
    const other = newStore();
    const otherRecord = approvedRecord(other, "exp-2");
    expect(verifyElnSignature(signature, otherRecord).valid).toBe(false);
    const moved = clone(otherRecord);
    moved.signatures.push(signature);
    const movedCheck = verifyElnRecordSnapshot(moved);
    expect(movedCheck.valid).toBe(false);
    expect(movedCheck.errors.join(" ")).toContain("record_hash");

    const revised = newStore();
    draftRecord(revised);
    revised.sign("exp-1", { actor: AUTHOR, meaning: "authored", components: AUTHOR_COMPONENTS, reason: "submit" });
    revised.sign("exp-1", { actor: REVIEWER, meaning: "reviewed", components: REVIEWER_COMPONENTS, reason: "reviewed" });
    revised.sign("exp-1", { actor: APPROVER, meaning: "approved", components: APPROVER_COMPONENTS, reason: "approved" });
    const versionTwo = clone(revised.getRecord("exp-1"));
    versionTwo.signatures = [];
    versionTwo.versions.push({
      ...versionTwo.versions[0],
      version: 2,
      reason: "revised",
      content: { sample_id: "sample-1", temp_c: 64.0 },
      content_sha256: "0".repeat(64),
      prev_version_sha256: versionTwo.versions[0].version_sha256,
      version_sha256: "1".repeat(64),
    });
    versionTwo.head_version = 2;
    versionTwo.status = "draft";
    expect(verifyElnRecordSnapshot(versionTwo).valid).toBe(false);

    // Duplicate/replayed envelope inside one snapshot is rejected.
    const duplicated = clone(approved);
    duplicated.signatures.push(clone(approved.signatures[1]));
    const duplicateCheck = verifyElnRecordSnapshot(duplicated);
    expect(duplicateCheck.valid).toBe(false);
    expect(duplicateCheck.errors.join(" ")).toContain("duplicate signature_id");
    expect(duplicateCheck.errors.join(" ")).toContain("replayed ceremony_id");

    // Tampering record content, version reason, or signature fields is rejected.
    const contentTamper = clone(approved);
    contentTamper.versions[0].content.temp_c = 99;
    expect(verifyElnRecordSnapshot(contentTamper).errors.join(" ")).toContain("content_sha256");

    const reasonTamper = clone(approved);
    reasonTamper.versions[0].reason = "forged reason";
    expect(verifyElnRecordSnapshot(reasonTamper).errors.join(" ")).toContain("version_sha256");

    const signatureTamper = clone(approved);
    signatureTamper.signatures[2].reason = "forged approval";
    expect(verifyElnRecordSnapshot(signatureTamper).errors.join(" ")).toContain("signature_sha256");

    const meaningTamper = clone(approved);
    meaningTamper.signatures[2].meaning = "rejected";
    expect(verifyElnRecordSnapshot(meaningTamper).valid).toBe(false);
  });

  it("does not allow snapshots to mutate store state", () => {
    const store = newStore();
    const record = draftRecord(store);
    expect(() => {
      (record.versions[0] as any).reason = "mutated";
    }).toThrow();
    expect(store.getRecord("exp-1")?.versions[0]?.reason).toBe("initial entry");
    expect(store.verify().valid).toBe(true);
  });
});

describe("sample chain-of-custody", () => {
  it("records an append-only custody chain and verifies it", () => {
    const store = newStore();
    const registered = store.registerSample({
      sample_id: "sample-1",
      name: "Protein aliquot A",
      actor: AUTHOR,
      reason: "received from vendor",
      location: "freezer-1",
      metadata: { lot: "L-001" },
    });
    expect(registered.status).toBe("active");
    expect(registered.custody).toHaveLength(1);
    expect(registered.custody[0]?.type).toBe("registered");
    const transferred = store.transferCustody("sample-1", {
      actor: AUTHOR,
      to_custodian: "bob",
      location: "bench-2",
      reason: "handoff for review",
    });
    expect(transferred.custody).toHaveLength(2);
    expect(transferred.custody[1]?.prev_event_sha256).toBe(transferred.custody[0]?.event_sha256);
    expect(transferred.current_custodian).toBe("bob");
    const consumed = store.transferCustody("sample-1", {
      actor: APPROVER,
      to_custodian: "bob",
      event_type: "consumed",
      reason: "used in assay",
    });
    expect(consumed.status).toBe("consumed");
    expect(verifyElnSample(consumed)).toEqual({ valid: true, errors: [] });
    expectCode(() => store.transferCustody("sample-1", {
      actor: AUTHOR,
      to_custodian: "carol",
      reason: "after consumption",
    }), "SAMPLE_CLOSED");
    expect(store.verify().valid).toBe(true);
  });

  it("rejects tampered or truncated custody events", () => {
    const store = newStore();
    store.registerSample({ sample_id: "sample-1", actor: AUTHOR, reason: "registered" });
    const sample = store.transferCustody("sample-1", { actor: AUTHOR, to_custodian: "bob", reason: "transfer" });
    const tampered = clone(sample);
    tampered.custody[1].to_custodian = "mallory";
    expect(verifyElnSample(tampered).errors.join(" ")).toContain("event_sha256");
    const truncated = clone(sample);
    truncated.custody = [truncated.custody[0]];
    expect(verifyElnSample(truncated).valid).toBe(false);
    expect(verifyElnSample({ ...clone(sample), current_custodian: "mallory" }).valid).toBe(false);
  });
});
