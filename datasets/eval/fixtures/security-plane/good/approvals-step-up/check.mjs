// Offline verifier for step-up on a high-risk approval: refused without a
// grant, allowed with an action-bound grant, bound to the exact action digest.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

const sha256 = (value) => createHash("sha256").update(value).digest("hex");
function jcs(value) {
  if (Array.isArray(value)) return `[${value.map(jcs).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const keys = Object.keys(value).sort();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${jcs(value[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}
function fail(message) {
  console.error(`FAIL: ${message}`);
  process.exit(1);
}
function assert(condition, message) {
  if (!condition) fail(message);
}

const record = JSON.parse(readFileSync("record.json", "utf8"));
const withoutGrant = JSON.parse(readFileSync("decide-without-grant.json", "utf8"));
const grant = JSON.parse(readFileSync("grant.json", "utf8"));
const withGrant = JSON.parse(readFileSync("decide-with-grant.json", "utf8"));
const clock = JSON.parse(readFileSync("now.json", "utf8"));

assert(record.kind === "spend", "the case must be a high-risk (spend) approval");
assert(withoutGrant.ok === false, "a high-risk approve without a grant must be refused");
assert(withoutGrant.code === "step_up_required", `refusal code ${withoutGrant.code} != step_up_required`);
assert(withoutGrant.status === "pending", "a refused approve must leave the record pending");

const actionDigest = sha256(
  jcs({
    approvalId: record.id,
    workspaceId: record.workspaceId,
    tool: record.action.tool,
    action: record.action.action,
    target: record.action.target,
    s2ActionHash: record.action.s2ActionHash ?? null,
    inputDigest: record.action.inputDigest,
  }),
);
assert(grant.scope === "action", "the grant must be action-bound");
assert(grant.approvalId === record.id, "the grant must name this approval");
assert(grant.actionDigest === actionDigest, "the grant must bind the exact action digest");
assert(grant.operatorId === withGrant.decidedBy, "the grant operator must be the deciding operator");
assert(grant.workspaceId === null || grant.workspaceId === record.workspaceId, "grant workspace must match");
assert(Date.parse(grant.obtainedAt) <= Date.parse(clock.now), "grant must exist at decision time");
assert(Date.parse(grant.expiresAt) > Date.parse(clock.now), "grant must be unexpired at decision time");
assert(grant.confirmation.explicit === true, "a grant requires explicit confirmation");

assert(withGrant.ok === true, "an approve with a valid grant must succeed");
assert(withGrant.status === "approved", "the record must be approved");
assert(withGrant.stepUp?.verified === true, "the decision must record a verified step-up");
assert(withGrant.stepUp?.method === grant.method, "step-up method must match the grant");
assert(withGrant.stepUp?.proofDigest === sha256(grant.grantId), "proof digest must commit to the grant id");
console.log("ok: step-up");
