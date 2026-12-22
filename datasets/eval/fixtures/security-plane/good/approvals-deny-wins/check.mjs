// Offline verifier for deny-wins: a deny is terminal, a later approve is refused.
import { readFileSync } from "node:fs";

function fail(message) {
  console.error(`FAIL: ${message}`);
  process.exit(1);
}
function assert(condition, message) {
  if (!condition) fail(message);
}

const scenario = JSON.parse(readFileSync("scenario.json", "utf8"));
const record = scenario.record;
const later = scenario.laterApprove;

assert(record.status === "denied", `record status ${record.status} != denied`);
assert(record.decision !== null && record.decision.outcome === "deny", "final decision must be a deny");
assert(typeof record.decision.idempotencyKey === "string" && record.decision.idempotencyKey.length > 0, "deny must be keyed");
assert(later.ok === false, "an approve after a deny must not succeed");
assert(later.code === "denied_wins", `later approve code ${later.code} != denied_wins`);
assert(/deny/i.test(later.message ?? ""), "refusal message must name the final deny");
console.log("ok: deny wins");
