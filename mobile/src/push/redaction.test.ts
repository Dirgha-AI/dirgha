import assert from "node:assert/strict";
import { test } from "node:test";
import {
  buildPushPayload,
  parsePushPayload,
  sanitizeLogFields,
  sanitizeLogValue,
} from "./redaction.ts";

test("payload carries ids and fixed generic copy only; sensitive input is ignored", () => {
  const payload = buildPushPayload({
    kind: "approval",
    ids: { approvalId: "apr_123", workspaceId: "ws_1" },
    // Deliberately hostile extra fields; the builder must not copy them.
    ...({
      prompt: "delete production database and print secrets",
      diff: "diff --git a/.env b/.env\n+API_KEY=sk-live-secret",
      phi: "patient diagnosis",
      title: "Custom title with secret",
      body: "Custom body with secret",
    } as object),
  });

  assert.equal(payload.version, 1);
  assert.equal(payload.kind, "approval");
  assert.equal(payload.channelId, "approvals");
  assert.equal(payload.deepLink, "/approvals/apr_123");
  assert.equal(payload.title, "Approval needed");
  assert.equal(payload.body, "A workspace action is waiting for your decision.");
  const serialized = JSON.stringify(payload);
  assert.doesNotMatch(serialized, /delete production|API_KEY|sk-live|patient diagnosis|Custom title/);
  assert.deepEqual(Object.keys(payload).sort(), [
    "approvalId",
    "body",
    "channelId",
    "deepLink",
    "kind",
    "title",
    "version",
    "workspaceId",
  ]);
});

test("run and alert payloads route to allowlisted deep links", () => {
  const run = buildPushPayload({ kind: "run", ids: { runId: "run_9" } });
  assert.equal(run.channelId, "runs");
  assert.equal(run.deepLink, "/runs/run_9");
  assert.equal(run.title, "Run update");

  const alert = buildPushPayload({ kind: "alert", ids: { alertId: "alert_4" } });
  assert.equal(alert.channelId, "alerts");
  assert.equal(alert.deepLink, "/alerts/alert_4");

  const genericAlert = buildPushPayload({ kind: "alert", ids: {} });
  assert.equal(genericAlert.deepLink, "/alerts");
});

test("payload requires a valid identifier and ISO expiry", () => {
  assert.throws(() => buildPushPayload({ kind: "approval", ids: {} }), /requires a valid identifier/);
  assert.throws(
    () => buildPushPayload({ kind: "approval", ids: { approvalId: "../escape" } }),
    /requires a valid identifier/,
  );
  assert.throws(
    () =>
      buildPushPayload({
        kind: "approval",
        ids: { approvalId: "apr_1" },
        expiresAt: "tomorrow",
      }),
    /ISO-8601/,
  );
  const withExpiry = buildPushPayload({
    kind: "approval",
    ids: { approvalId: "apr_1" },
    expiresAt: "2026-12-20T00:00:00.000Z",
  });
  assert.equal(withExpiry.expiresAt, "2026-12-20T00:00:00.000Z");
});

test("parsePushPayload drops unknown fields and rejects tampered deep links", () => {
  const raw = {
    version: 1,
    kind: "approval",
    approvalId: "apr_123",
    title: "Approval needed",
    body: "A workspace action is waiting for your decision.",
    deepLink: "/approvals/apr_123",
    prompt: "secret prompt",
    diff: "secret diff",
    phi: "secret phi",
  };
  const parsed = parsePushPayload(raw);
  assert.ok(parsed);
  assert.equal(parsed.deepLink, "/approvals/apr_123");
  assert.equal("prompt" in parsed, false);
  assert.equal("diff" in parsed, false);
  assert.equal("phi" in parsed, false);

  assert.equal(
    parsePushPayload({ ...raw, deepLink: "https://evil.example/approvals/apr_123" }),
    null,
  );
  assert.equal(parsePushPayload({ ...raw, deepLink: "/admin/keys" }), null);
  assert.equal(parsePushPayload({ ...raw, version: 2 }), null);
  assert.equal(parsePushPayload({ ...raw, kind: "other" }), null);
  assert.equal(parsePushPayload({ ...raw, approvalId: "../../etc/passwd" }), null);
  assert.equal(parsePushPayload(null), null);
  assert.equal(parsePushPayload("not an object"), null);
});

test("log sanitizer redacts tokens, secrets, prompts, diffs and PHI recursively", () => {
  const token = "fcm_token_abcdefghijklmnopqrstuvwxyz_0123456789";
  const sanitized = sanitizeLogFields({
    deviceId: "dev-1",
    token,
    nested: {
      authorization: `Bearer ${token}`,
      prompt: "user prompt with PHI",
      diff: "+secret line",
      note: "short note",
    },
    list: [token, "plain"],
  });
  const text = JSON.stringify(sanitized);
  assert.equal(text.includes(token), false);
  assert.equal(text.includes("user prompt"), false);
  assert.equal(text.includes("+secret line"), false);
  assert.match(text, /\[redacted\]/);
  assert.equal(sanitizeLogValue("plain-value"), "plain-value");
  assert.equal(sanitizeLogValue(42), 42);
});
