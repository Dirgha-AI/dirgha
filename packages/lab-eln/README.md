# Dirgha Lab ELN/LIMS records

Offline ELN/LIMS record primitives for Dirgha Lab: immutable versioned records,
approval states, author/reviewer/approver role matrix, e-signature ceremony,
sample chain-of-custody, immutable audit trail export/verification, and
deterministic `.eln` / RO-Crate export with a local structural validator.

**It supports controls; it is not validated and is not GxP / 21 CFR Part 11
compliant.** See [`docs/lab/ELN-RECORDS.md`](../../docs/lab/ELN-RECORDS.md).

The package uses only Node built-ins (`node:crypto`, `node:zlib`) and sibling
lab packages. It performs no network access and contacts no hardware.

## Quick start

```ts
import {
  ElnStore,
  buildElnArchive,
  validateElnArchive,
  exportElnAudit,
  verifyElnAuditExport,
} from "@dirgha/lab-eln";

const store = new ElnStore();
store.createRecord({
  record_id: "exp-1",
  kind: "experiment",
  title: "Thermostability run",
  actor: { actor_id: "alice", roles: ["author"] },
  reason: "initial entry",
  content: { sample_id: "sample-1", temp_c: 62.4 },
});

// Two distinct signing components; only domain-separated digests are stored.
store.sign("exp-1", {
  actor: { actor_id: "alice", roles: ["author"] },
  meaning: "authored",
  components: ["password", "hardware-token"],
  reason: "submit for review",
});
store.sign("exp-1", {
  actor: { actor_id: "bob", roles: ["reviewer"] },
  meaning: "reviewed",
  components: ["bob-password", "bob-token"],
  reason: "checked calculations",
});
store.sign("exp-1", {
  actor: { actor_id: "carol", roles: ["approver"] },
  meaning: "approved",
  components: ["carol-password", "carol-token"],
  reason: "approved for record",
});

store.registerSample({
  sample_id: "sample-1",
  actor: { actor_id: "alice", roles: ["author"] },
  reason: "received from vendor",
  location: "freezer-1",
});
store.transferCustody("sample-1", {
  actor: { actor_id: "alice", roles: ["author"] },
  to_custodian: "bob",
  reason: "handoff for review",
});

const audit = exportElnAudit(store.auditTrail());
console.log(verifyElnAuditExport(audit.jsonl, audit.manifest));

const archive = buildElnArchive(store, { name: "Thermostability study", license: "Apache-2.0" });
console.log(validateElnArchive(archive));
console.log(store.verify());
```
