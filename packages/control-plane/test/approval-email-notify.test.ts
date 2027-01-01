/**
 * Direct assertions for the approval notifier (`src/approvals/notify.ts`).
 *
 * The routing tests cover skipped-when-unconfigured and failure recording
 * through the HTTP route; these tests drive `sendApprovalEmail` itself with a
 * stubbed `fetch` so the request body, the success and no-recipient outcomes,
 * and the error classifications are asserted at the public boundary.
 */

import assert from "node:assert/strict";
import test from "node:test";
import { sendApprovalEmail } from "../src/approvals/notify.ts";
import type { ApprovalRow } from "../src/types.ts";
import type { ResendConfig } from "../src/config.ts";

const NOW = new Date("2027-01-01T10:00:00.000Z");
const EXPIRES = "2027-01-01T10:05:00.000Z";

const approval: ApprovalRow = {
  id: "apr_123",
  workspaceId: "ws_1",
  tool: "shell",
  action: "exec",
  target: "build-host-01",
  inputJson: "{}",
  hostDigest: "digest_abc",
  ruleId: null,
  ttlSeconds: 300,
  requestedAt: "2027-01-01T09:59:00.000Z",
  expiresAt: EXPIRES,
  status: "pending",
  decidedAt: null,
  decidedBy: null,
  decisionNote: null,
  decisionSignature: null,
  decisionTicketJson: null,
  requestedBy: null,
  assigneeUserId: null,
  assigneeRole: "approver",
  notify: "email",
  notifyStatus: null,
  notifyReason: null,
};

const resend: ResendConfig = {
  apiKey: "re_test_key_not_real",
  apiBase: "https://mail.example.test",
  from: "Dirgha <hello@dirgha.ai>",
  notifyTo: null,
};

function withFetch(
  implementation: typeof fetch,
  run: (calls: Array<{ url: string; init: RequestInit }>) => Promise<void>,
): Promise<void> {
  const original = globalThis.fetch;
  const calls: Array<{ url: string; init: RequestInit }> = [];
  globalThis.fetch = ((url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init: init ?? {} });
    return implementation(url, init);
  }) as typeof fetch;
  return run(calls).finally(() => {
    globalThis.fetch = original;
  });
}

test("sendApprovalEmail posts one /emails request and reports sent", async () => {
  await withFetch(
    async () => new Response(JSON.stringify({ id: "email_1" }), { status: 200 }),
    async (calls) => {
      const outcome = await sendApprovalEmail({
        resend,
        approval,
        recipients: ["approver-a@example.test", "approver-b@example.test"],
        now: NOW,
      });

      assert.deepEqual(outcome, { status: "sent", reason: null });
      assert.equal(calls.length, 1, "exactly one provider request");
      const [{ url, init }] = calls;
      assert.equal(url, "https://mail.example.test/emails");
      assert.equal(init.method, "POST");
      assert.equal(
        (init.headers as Record<string, string>).authorization,
        ["Bearer", resend.apiKey].join(" "),
      );
      assert.equal((init.headers as Record<string, string>)["content-type"], "application/json");

      const body = JSON.parse(String(init.body)) as {
        from: string;
        to: string[];
        subject: string;
        text: string;
      };
      assert.equal(body.from, resend.from);
      assert.deepEqual(body.to, ["approver-a@example.test", "approver-b@example.test"]);
      assert.equal(body.subject, "Approval needed: exec on build-host-01");
      assert.match(body.text, /Tool:\s+shell/);
      assert.match(body.text, /Action:\s+exec/);
      assert.match(body.text, /Target:\s+build-host-01/);
      assert.match(body.text, /Digest:\s+digest_abc/);
      assert.match(body.text, new RegExp(`Expires: ${EXPIRES} \\(300s\\)`));
      assert.match(body.text, /Approval: apr_123/);
      assert.match(body.text, /POST \/api\/v1\/approvals\/apr_123\/decide/);
      assert.equal(String(init.body).includes("re_test_key_not_real"), false, "the API key stays in the header");
    },
  );
});

test("sendApprovalEmail reports no_recipients without calling the provider", async () => {
  await withFetch(
    async () => {
      throw new Error("fetch must not be called without recipients");
    },
    async (calls) => {
      const outcome = await sendApprovalEmail({
        resend,
        approval,
        recipients: [],
        now: NOW,
      });
      assert.deepEqual(outcome, { status: "skipped", reason: "no_recipients" });
      assert.equal(calls.length, 0);
    },
  );
});

test("sendApprovalEmail maps timeout and network failures", async () => {
  await withFetch(
    async () => {
      const timeout = new Error("timed out");
      timeout.name = "TimeoutError";
      throw timeout;
    },
    async () => {
      assert.deepEqual(
        await sendApprovalEmail({ resend, approval, recipients: ["a@example.test"], now: NOW }),
        { status: "failed", reason: "timeout" },
      );
    },
  );

  await withFetch(
    async () => {
      throw new TypeError("connect ECONNREFUSED");
    },
    async () => {
      assert.deepEqual(
        await sendApprovalEmail({ resend, approval, recipients: ["a@example.test"], now: NOW }),
        { status: "failed", reason: "network_error" },
      );
    },
  );
});

test("sendApprovalEmail suppresses the provider body on a non-2xx response", async () => {
  await withFetch(
    async () => new Response("error echoing approver-a@example.test", { status: 503 }),
    async () => {
      const outcome = await sendApprovalEmail({
        resend,
        approval,
        recipients: ["approver-a@example.test"],
        now: NOW,
      });
      assert.deepEqual(outcome, { status: "failed", reason: "http_503" });
      assert.equal(String(outcome.reason).includes("approver-a@example.test"), false);
    },
  );
});
