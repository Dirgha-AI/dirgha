import test from "node:test";
import assert from "node:assert/strict";
import { ApprovalDeepLinkRouter, parseApprovalDeepLink } from "./deep-link.ts";
import type { ApprovalRoute } from "./deep-link.ts";

test("parses the app-scheme approval link with action and source", () => {
  const result = parseApprovalDeepLink("dirgha://approvals/apr_123?action=approve&source=push");
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.approvalId, "apr_123");
  assert.equal(result.action, "approve");
  assert.equal(result.source, "push");
});

test("parses the app route form dirgha://app/approvals/:id", () => {
  const result = parseApprovalDeepLink("dirgha://app/approvals/apr-9?action=refuse");
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.approvalId, "apr-9");
  assert.equal(result.action, "deny");
});

test("parses the universal link and defaults source to link", () => {
  const result = parseApprovalDeepLink("https://dirgha.ai/app/approvals/apr_777");
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.approvalId, "apr_777");
  assert.equal(result.action, undefined);
  assert.equal(result.source, "link");
});

test("rejects an unsupported scheme", () => {
  const result = parseApprovalDeepLink("slack://approvals/apr_1");
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.reason, "unsupported_scheme");
});

test("rejects http and untrusted hosts", () => {
  for (const link of [
    "http://dirgha.ai/app/approvals/apr_1",
    "https://dirgha.ai.evil.example/app/approvals/apr_1",
    "https://evil.example/app/approvals/apr_1",
    "dirgha://evil/apr_1",
  ]) {
    const result = parseApprovalDeepLink(link);
    assert.equal(result.ok, false, link);
    if (result.ok) continue;
    assert.ok(
      result.reason === "untrusted_host" || result.reason === "unsupported_scheme",
      `${link} -> ${result.reason}`,
    );
  }
});

test("rejects a path that is not an approval route", () => {
  for (const link of [
    "https://dirgha.ai/app/runs/run_1",
    "dirgha://approvals/apr_1/extra",
    "https://dirgha.ai/app/approvals",
  ]) {
    const result = parseApprovalDeepLink(link);
    assert.equal(result.ok, false, link);
    if (result.ok) continue;
    assert.equal(result.reason, "unsupported_path", link);
  }
});

test("rejects malformed or oversized approval ids", () => {
  const tooLong = "a".repeat(65);
  for (const link of [
    "https://dirgha.ai/app/approvals/apr..1",
    "https://dirgha.ai/app/approvals/apr%2F1",
    `https://dirgha.ai/app/approvals/${tooLong}`,
    "dirgha://approvals/-leading-dash",
  ]) {
    const result = parseApprovalDeepLink(link);
    assert.equal(result.ok, false, link);
    if (result.ok) continue;
    assert.equal(result.reason, "invalid_approval_id", link);
  }
});

test("rejects encoded path traversal", () => {
  const result = parseApprovalDeepLink("https://dirgha.ai/app/approvals/%2e%2e");
  assert.equal(result.ok, false);
});

test("rejects credential-shaped parameters and userinfo", () => {
  const withToken = parseApprovalDeepLink("https://dirgha.ai/app/approvals/apr_1?token=secret");
  assert.equal(withToken.ok, false);
  if (!withToken.ok) assert.equal(withToken.reason, "credential_in_link");

  const withUserinfo = parseApprovalDeepLink("https://user:pass@dirgha.ai/app/approvals/apr_1");
  assert.equal(withUserinfo.ok, false);
  if (!withUserinfo.ok) assert.equal(withUserinfo.reason, "credential_in_link");
});

test("rejects an unknown action hint", () => {
  const result = parseApprovalDeepLink("dirgha://approvals/apr_1?action=maybe");
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.reason, "invalid_action");
});

test("rejects malformed urls", () => {
  for (const link of ["", "   ", "not a url"]) {
    const result = parseApprovalDeepLink(link);
    assert.equal(result.ok, false, JSON.stringify(link));
    if (!result.ok) assert.equal(result.reason, "invalid_url");
  }
});

test("router dispatches valid links and ignores invalid ones", () => {
  const routes: ApprovalRoute[] = [];
  const router = new ApprovalDeepLinkRouter((route) => routes.push(route));

  router.handle("dirgha://approvals/apr_1?action=deny&source=push");
  router.handle("https://evil.example/app/approvals/apr_2");
  router.handle("https://dirgha.ai/app/approvals/apr_3");

  assert.deepEqual(routes, [
    { approvalId: "apr_1", action: "deny", source: "push" },
    { approvalId: "apr_3", source: "link" },
  ]);
});

test("router unregister stops dispatch", () => {
  const routes: ApprovalRoute[] = [];
  const router = new ApprovalDeepLinkRouter((route) =>
    routes.push({ ...route, approvalId: `first:${route.approvalId}` }),
  );
  const off = router.register((route) =>
    routes.push({ ...route, approvalId: `second:${route.approvalId}` }),
  );
  router.handle("dirgha://approvals/apr_1");
  off();
  router.handle("dirgha://approvals/apr_2");
  assert.deepEqual(routes, [{ approvalId: "second:apr_1", source: "link" }]);
});
