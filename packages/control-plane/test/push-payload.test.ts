import assert from "node:assert/strict";
import { test } from "node:test";
import { buildPushPayload, parsePushPayload } from "../src/push/payload.ts";

test("server push payload keeps identifiers and generic copy only", () => {
  const payload = buildPushPayload({
    kind: "approval",
    ids: { approvalId: "apr_42", workspaceId: "ws_1" },
    ...({
      prompt: "secret prompt",
      diff: "secret diff",
      phi: "secret phi",
      title: "secret title",
      body: "secret body",
    } as object),
  });
  assert.deepEqual(payload, {
    version: 1,
    kind: "approval",
    channelId: "approvals",
    title: "Approval needed",
    body: "A workspace action is waiting for your decision.",
    deepLink: "/approvals/apr_42",
    approvalId: "apr_42",
    workspaceId: "ws_1",
  });
  const text = JSON.stringify(payload);
  assert.equal(text.includes("secret"), false);
});

test("server payload builder rejects missing ids and bad expiry, parser rejects tampered links", () => {
  assert.throws(() => buildPushPayload({ kind: "run", ids: {} }), /valid identifier/);
  assert.throws(
    () =>
      buildPushPayload({
        kind: "alert",
        ids: { alertId: "alert_1" },
        expiresAt: "not-a-date",
      }),
    /ISO-8601/,
  );
  const run = buildPushPayload({ kind: "run", ids: { runId: "run_7" } });
  assert.equal(run.deepLink, "/runs/run_7");
  assert.equal(parsePushPayload(run)?.runId, "run_7");
  assert.equal(parsePushPayload({ ...run, deepLink: "javascript:alert(1)" }), null);
  assert.equal(parsePushPayload({ ...run, kind: "unknown" }), null);
  const withPrompt = parsePushPayload({ ...run, prompt: "secret" }) as Record<string, unknown> | null;
  assert.equal(withPrompt?.prompt, undefined);
});
