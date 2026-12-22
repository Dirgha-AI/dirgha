import test from "node:test";
import assert from "node:assert/strict";
import { BiometricStepUp } from "./biometrics.ts";
import type { BiometricGate } from "./biometrics.ts";
import { ApprovalRoundTrip } from "./decide.ts";
import { ApprovalOutbox, MemoryOutboxStore } from "./outbox.ts";
import {
  APPROVAL_SHEET_CSS,
  ApprovalSheetPresenter,
  buildApprovalSheetModel,
  formatRemaining,
  renderApprovalSheet,
} from "./sheet.ts";
import type { ApprovalSheetHost } from "./sheet.ts";
import { ApprovalAckTracker } from "./sse.ts";
import type { ApprovalSummary, DecideApiResult, DecideRequest } from "./types.ts";

function approval(overrides: Partial<ApprovalSummary> = {}): ApprovalSummary {
  return {
    id: "apr_1",
    tool: "shell",
    action: "run",
    target: "npm test",
    status: "pending",
    requestedAt: "2026-12-19T00:00:00.000Z",
    expiresAt: "2026-12-19T01:00:00.000Z",
    ...overrides,
  };
}

function host(): ApprovalSheetHost & { html: string; focused: string[] } {
  return {
    html: "",
    focused: [],
    setHtml(html: string) {
      this.html = html;
    },
    focus(selector: string) {
      this.focused.push(selector);
    },
  };
}

function createPresenter(options: { biometrics?: BiometricGate; now?: number } = {}) {
  let now = options.now ?? Date.parse("2026-12-19T00:30:00.000Z");
  const biometrics: BiometricGate = options.biometrics ?? {
    availability: async () => "available",
    authenticate: async () => ({ ok: true }),
  };
  const requests: DecideRequest[] = [];
  const tracker = new ApprovalAckTracker();
  const roundTrip = new ApprovalRoundTrip({
    api: {
      get: async () => ({ kind: "ok", approval: approval() }),
      decide: async (request) => {
        requests.push(request);
        const result: DecideApiResult = {
          kind: "ok",
          approval: approval({ status: request.decision === "approve" ? "approved" : "refused" }),
        };
        tracker.handle({
          id: `evt_${requests.length}`,
          type: "approval.decided",
          approvalId: request.approvalId,
          status: result.approval.status,
          receivedAt: now,
        });
        return result;
      },
    },
    session: { reauthenticate: async () => true },
    stepUp: new BiometricStepUp(biometrics),
    acks: tracker,
    outbox: new ApprovalOutbox({ store: new MemoryOutboxStore() }),
    clock: { now: () => now },
    ids: () => "key_1",
  });
  const sheetHost = host();
  const presenter = new ApprovalSheetPresenter({
    roundTrip,
    biometrics,
    host: sheetHost,
    clock: { now: () => now },
    confirmWindowMs: 5_000,
  });
  return {
    presenter,
    host: sheetHost,
    requests,
    roundTrip,
    advance: (ms: number) => {
      now += ms;
    },
  };
}

async function waitFor(predicate: () => boolean, attempts = 30): Promise<void> {
  for (let i = 0; i < attempts; i += 1) {
    if (predicate()) return;
    await Promise.resolve();
  }
  throw new Error("condition was not met");
}

function idsIn(html: string): Set<string> {
  return new Set([...html.matchAll(/id="([^"]+)"/g)].map((match) => match[1] as string));
}

test("sheet markup is an accessible modal dialog", async () => {
  const h = createPresenter();
  await h.presenter.open(approval());
  const html = h.host.html;

  assert.match(html, /role="dialog"/);
  assert.match(html, /aria-modal="true"/);
  assert.match(html, /tabindex="-1"/);
  const labelledBy = /aria-labelledby="([^"]+)"/.exec(html)?.[1];
  const describedBy = /aria-describedby="([^"]+)"/.exec(html)?.[1];
  const ids = idsIn(html);
  assert.ok(labelledBy && ids.has(labelledBy));
  assert.ok(describedBy && ids.has(describedBy));
  assert.match(html, /<h1[^>]*id="approval-title-apr_1"/);
  assert.deepEqual(h.host.focused, [".approval-sheet"]);
});

test("both actions are real buttons with names and a described hint", async () => {
  const h = createPresenter();
  await h.presenter.open(approval());
  const html = h.host.html;

  assert.match(html, /<button type="button"[^>]*data-decision="deny"[^>]*>Deny<\/button>/);
  assert.match(html, /<button type="button"[^>]*data-decision="approve"[^>]*>Approve<\/button>/);
  assert.match(html, /aria-describedby="approval-hint-apr_1"/);
  assert.match(html, /role="status" aria-live="polite" aria-atomic="true"/);
  assert.match(html, /role="group" aria-label="Approval actions"/);
});

test("approve is disabled with honest copy when biometrics are unavailable", () => {
  const model = buildApprovalSheetModel({
    state: {
      approval: approval(),
      phase: "pending",
      updatedAt: 0,
    },
    biometrics: "unavailable",
    now: Date.parse("2026-12-19T00:30:00.000Z"),
  });
  assert.equal(model.approve.disabled, true);
  assert.equal(model.deny.disabled, false);
  assert.match(model.biometricHint, /unavailable/);
  const html = renderApprovalSheet(model);
  assert.match(html, /data-decision="approve"[^>]*aria-disabled="true"/);
  assert.match(html, /data-decision="deny"[^>]*aria-disabled="false"/);
});

test("dynamic text is escaped, never injected as markup", () => {
  const model = buildApprovalSheetModel({
    state: {
      approval: approval({
        action: `run <script>alert("x")</script>`,
        target: `"><img src=x onerror=alert(1)>`,
      }),
      phase: "pending",
      updatedAt: 0,
    },
    biometrics: "available",
    now: Date.parse("2026-12-19T00:30:00.000Z"),
  });
  const html = renderApprovalSheet(model);
  assert.ok(!html.includes("<script>"));
  assert.ok(!html.includes("<img"));
  assert.match(html, /&lt;script&gt;/);
  assert.match(html, /&quot;&gt;&lt;img/);
});

test("the 320px layout contract is fluid with 48px targets", () => {
  assert.match(APPROVAL_SHEET_CSS, /max-width: 32rem/);
  assert.match(APPROVAL_SHEET_CSS, /width: 100%/);
  // 48dp minimum (46ae4cd0): 3rem at the 16px root is 48px. The old 2.75rem
  // (44px) value must not come back.
  assert.match(APPROVAL_SHEET_CSS, /min-height: 3rem/);
  assert.doesNotMatch(APPROVAL_SHEET_CSS, /min-height: 2\.75rem/);
  assert.match(APPROVAL_SHEET_CSS, /@media \(max-width: 360px\)/);
  assert.match(APPROVAL_SHEET_CSS, /flex-wrap: wrap/);

  const fixedWidths = [...APPROVAL_SHEET_CSS.matchAll(/(?<!max-)(?<!min-)width:\s*(\d+)px/g)].map((m) => Number(m[1]));
  for (const width of fixedWidths) assert.ok(width <= 320, `fixed width ${width}px exceeds 320px`);
});

test("first tap arms, second tap submits the decision", async () => {
  const h = createPresenter();
  await h.presenter.open(approval());

  assert.equal(h.presenter.press("approve"), "armed");
  assert.match(h.host.html, /data-confirm="true"/);
  assert.match(h.host.html, /Tap Approve again to confirm/);
  assert.equal(h.requests.length, 0);

  assert.equal(h.presenter.press("approve"), "submitted");
  await waitFor(() => h.host.html.includes('data-phase="acked"'));
  assert.equal(h.requests.length, 1);
  assert.equal(h.requests[0]?.idempotencyKey, "key_1");
  assert.match(h.host.html, /Approved\. The agent is continuing\./);
});

test("deny also needs a confirm tap", async () => {
  const h = createPresenter();
  await h.presenter.open(approval());
  assert.equal(h.presenter.press("deny"), "armed");
  assert.equal(h.requests.length, 0);
  assert.equal(h.presenter.press("deny"), "submitted");
  await waitFor(() => h.requests.length === 1);
  assert.equal(h.requests[0]?.decision, "deny");
});

test("an armed confirm expires after the window", async () => {
  const h = createPresenter();
  await h.presenter.open(approval());
  assert.equal(h.presenter.press("approve"), "armed");
  h.advance(6_000);
  assert.equal(h.presenter.press("approve"), "armed");
  assert.equal(h.requests.length, 0);
});

test("approve press is blocked, not queued, when biometrics are unavailable", async () => {
  const h = createPresenter({
    biometrics: { availability: async () => "unavailable", authenticate: async () => ({ ok: true }) },
  });
  await h.presenter.open(approval());
  assert.equal(h.presenter.press("approve"), "blocked");
  assert.equal(h.requests.length, 0);
  assert.equal(h.presenter.press("deny"), "armed");
});

test("cancel clears an armed decision", async () => {
  const h = createPresenter();
  await h.presenter.open(approval());
  h.presenter.press("deny");
  h.presenter.cancel();
  assert.doesNotMatch(h.host.html, /data-confirm="true"/);
});

test("expiry copy counts down and reads expired at zero", () => {
  const now = Date.parse("2026-12-19T00:30:00.000Z");
  assert.equal(formatRemaining("2026-12-19T00:31:05.000Z", now), "1m 05s");
  assert.equal(formatRemaining("2026-12-19T00:30:30.000Z", now), "30s");
  assert.equal(formatRemaining("2026-12-19T00:29:59.000Z", now), "expired");
  assert.equal(formatRemaining("not-a-date", now), "expired");
});

test("queued and expired states render honest messages", () => {
  const now = Date.parse("2026-12-19T00:30:00.000Z");
  const queued = buildApprovalSheetModel({
    state: {
      approval: approval(),
      phase: "queued",
      optimistic: "approve",
      message: "You are offline. The decision is queued and will send when you reconnect.",
      updatedAt: 0,
    },
    biometrics: "available",
    now,
  });
  assert.equal(queued.tone, "warning");
  assert.match(queued.liveMessage, /queued/);
  assert.equal(queued.canDismiss, true);

  const expired = buildApprovalSheetModel({
    state: {
      approval: approval({ status: "expired", expiresAt: "2026-12-19T00:29:00.000Z" }),
      phase: "expired",
      updatedAt: 0,
    },
    biometrics: "available",
    now,
  });
  assert.equal(expired.expired, true);
  assert.equal(expired.approve.disabled, true);
  assert.equal(expired.deny.disabled, true);
  assert.equal(expired.tone, "error");
});

test("a cancelled record renders honestly and offers no decision", () => {
  const now = Date.parse("2026-12-19T00:30:00.000Z");
  const model = buildApprovalSheetModel({
    state: { approval: approval({ status: "cancelled" }), phase: "cancelled", updatedAt: 0 },
    biometrics: "available",
    now,
  });
  assert.equal(model.cancelled, true);
  assert.equal(model.title, "run cancelled");
  assert.equal(model.tone, "warning");
  assert.equal(model.approve.disabled, true);
  assert.equal(model.deny.disabled, true);
  assert.match(model.liveMessage, /cancelled\. Nothing was decided/);
  assert.match(model.biometricHint, /cancelled/);

  const html = renderApprovalSheet(model);
  assert.match(html, /data-phase="cancelled"/);
  assert.match(html, /data-decision="approve"[^>]*aria-disabled="true"/);
  assert.match(html, /data-decision="deny"[^>]*aria-disabled="true"/);
  assert.doesNotMatch(html, /data-confirm="true"/);
  assert.match(html, /Cancelled before a decision\./);
  assert.doesNotMatch(html, /Expires in/);
});

test("a cancelled record cannot be armed or submitted", async () => {
  const h = createPresenter();
  await h.presenter.open(approval({ status: "cancelled" }));
  assert.match(h.host.html, /data-phase="cancelled"/);
  assert.equal(h.presenter.press("approve"), "blocked");
  assert.equal(h.presenter.press("deny"), "blocked");
  assert.equal(h.requests.length, 0);
  assert.doesNotMatch(h.host.html, /data-confirm="true"/);
  assert.match(h.host.html, /Nothing was decided/);
});
