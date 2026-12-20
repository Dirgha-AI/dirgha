import { describe, expect, it } from "vitest";
import { ManualConnectivity } from "../outbox/connectivity";
import {
  buildConflictView,
  extractServerVersion,
  renderConflictCard,
  summarizePayload,
  type ConflictActionId,
} from "../outbox/conflict";
import { Outbox } from "../outbox/outbox";
import { MemoryOutboxStorage } from "../outbox/storage";
import type { OutboxHttpResponse, OutboxItem, OutboxSendRequest } from "../outbox/types";

function createHarness() {
  let now = 1_000_000;
  const storage = new MemoryOutboxStorage();
  const sent: OutboxSendRequest[] = [];
  const responses: Array<OutboxHttpResponse | Error> = [];
  let keyCounter = 0;
  const outbox = new Outbox({
    storage,
    connectivity: new ManualConnectivity(true),
    now: () => now,
    createIdempotencyKey: () => `key-${++keyCounter}`,
    transport: {
      async send(request) {
        sent.push(request);
        const next = responses.shift();
        if (next instanceof Error) throw next;
        return next ?? { status: 200 };
      },
    },
  });
  return {
    outbox,
    storage,
    sent,
    respond: (...next: Array<OutboxHttpResponse | Error>) => {
      responses.push(...next);
    },
    advance: (ms: number) => {
      now += ms;
    },
  };
}

async function conflictingItem(): Promise<{ item: OutboxItem; harness: ReturnType<typeof createHarness> }> {
  const harness = createHarness();
  await harness.outbox.enqueue({
    kind: "approval",
    method: "POST",
    url: "/api/approvals/42",
    body: { decision: "approve" },
    baseVersion: 3,
  });
  harness.respond({ status: 409, body: { version: 7, current: { status: "resolved" } } });
  await harness.outbox.drain();
  const [item] = await harness.outbox.conflicts();
  return { item, harness };
}

describe("409 handling", () => {
  it("parks the item as a conflict and keeps draining the queue", async () => {
    const harness = createHarness();
    await harness.outbox.enqueue({ method: "POST", url: "/api/approvals/1", body: { decision: "deny" } });
    await harness.outbox.enqueue({ method: "POST", url: "/api/runs", body: { text: "next" } });
    harness.respond(
      { status: 409, body: { version: 4, current: { status: "expired" } } },
      { status: 200 },
    );

    const result = await harness.outbox.drain();
    expect(result.conflicts).toBe(1);
    expect(result.acked).toBe(1);
    const [conflict] = await harness.outbox.conflicts();
    expect(conflict.serverResponse).toEqual({ version: 4, current: { status: "expired" } });
    expect(conflict.lastStatus).toBe(409);
    // The local intent is untouched: only the user decides what happens.
    expect(conflict.body).toEqual({ decision: "deny" });
  });

  it("does not silently apply the server version", async () => {
    const { item } = await conflictingItem();
    expect(item.body).toEqual({ decision: "approve" });
    expect(item.baseVersion).toBe(3);
  });
});

describe("conflict view model", () => {
  it("shows local and server sides with versions and actions", async () => {
    const { item } = await conflictingItem();
    const view = buildConflictView(item);
    expect(view).not.toBeNull();
    expect(view!.title).toBe("Approval changed on the server");
    expect(view!.local.summary).toContain("approve");
    expect(view!.local.version).toBe(3);
    expect(view!.local.requestHash).toBe(item.requestHash);
    expect(view!.server.summary).toContain("resolved");
    expect(view!.server.version).toBe(7);
    expect(view!.actions.map((action) => action.id)).toEqual(["keep", "retry", "discard"]);
    expect(view!.actions.filter((action) => action.destructive).map((action) => action.id)).toEqual([
      "discard",
    ]);
  });

  it("returns null for items that are not conflicts", async () => {
    const harness = createHarness();
    const { item } = await harness.outbox.enqueue({ method: "POST", url: "/x", body: {} });
    expect(buildConflictView(item!)).toBeNull();
  });

  it("extracts the server version from common envelopes", () => {
    expect(extractServerVersion({ version: 5 })).toBe(5);
    expect(extractServerVersion({ current: { baseVersion: "v2" } })).toBe("v2");
    expect(extractServerVersion({ data: { currentVersion: 9 } })).toBe(9);
    expect(extractServerVersion({ message: "no version" })).toBeUndefined();
    expect(extractServerVersion(undefined)).toBeUndefined();
  });

  it("summarizes and truncates arbitrary payloads", () => {
    expect(summarizePayload(undefined)).toBe("(no payload)");
    expect(summarizePayload("hello")).toBe("hello");
    expect(summarizePayload({ a: 1 })).toBe('{"a":1}');
    expect(summarizePayload("x".repeat(300), 10)).toHaveLength(10);
  });
});

describe("conflict resolution", () => {
  it("keep adopts the server version, re-hashes and requeues", async () => {
    const { item, harness } = await conflictingItem();
    const result = await harness.outbox.resolveConflict(item.id, "keep");
    expect(result.resolved).toBe(true);
    expect(result.requeued).toBe(true);
    const requeued = result.item!;
    expect(requeued.baseVersion).toBe(7);
    expect(requeued.idempotencyKey).not.toBe(item.idempotencyKey);
    expect(requeued.requestHash).not.toBe(item.requestHash);
    expect(requeued.state).toBe("queued");

    harness.respond({ status: 200 });
    await harness.outbox.drain();
    expect(harness.sent.at(-1)?.baseVersion).toBe(7);
    expect((await harness.outbox.conflicts())).toEqual([]);
  });

  it("keep accepts an explicit server version", async () => {
    const harness = createHarness();
    await harness.outbox.enqueue({ method: "POST", url: "/x", body: { value: 1 }, baseVersion: 1 });
    harness.respond({ status: 409, body: { message: "changed" } });
    await harness.outbox.drain();
    const [item] = await harness.outbox.conflicts();
    const result = await harness.outbox.resolveConflict(item.id, "keep", { serverVersion: 9 });
    expect(result.item?.baseVersion).toBe(9);
  });

  it("retry keeps the payload but uses a fresh key", async () => {
    const { item, harness } = await conflictingItem();
    const result = await harness.outbox.resolveConflict(item.id, "retry");
    expect(result.requeued).toBe(true);
    expect(result.item?.baseVersion).toBe(3);
    expect(result.item?.idempotencyKey).not.toBe(item.idempotencyKey);
    expect(result.item?.requestHash).toBe(item.requestHash);
  });

  it("discard removes the item", async () => {
    const { item, harness } = await conflictingItem();
    const result = await harness.outbox.resolveConflict(item.id, "discard");
    expect(result.removed).toBe(true);
    expect(await harness.outbox.conflicts()).toEqual([]);
    expect(await harness.storage.get(item.id)).toBeUndefined();
  });

  it("reports unresolved for missing or non-conflict items", async () => {
    const harness = createHarness();
    expect((await harness.outbox.resolveConflict("missing", "keep")).resolved).toBe(false);
    const { item } = await harness.outbox.enqueue({ method: "POST", url: "/x", body: {} });
    expect((await harness.outbox.resolveConflict(item!.id, "keep")).resolved).toBe(false);
  });
});

describe("conflict card rendering", () => {
  it("renders an accessible card with both sides and action buttons", async () => {
    const { item } = await conflictingItem();
    const view = buildConflictView(item)!;
    const actions: ConflictActionId[] = [];
    const card = renderConflictCard(document, view, (action) => actions.push(action));

    expect(card.getAttribute("role")).toBe("group");
    const heading = card.querySelector("h2")!;
    expect(card.getAttribute("aria-labelledby")).toBe(heading.id);
    expect(heading.textContent).toBe(view.title);
    expect(card.querySelector(".conflict-side--local dd")!.textContent).toContain("approve");
    expect(card.querySelector(".conflict-side--server dd")!.textContent).toContain("resolved");

    const buttons = [...card.querySelectorAll("button")];
    expect(buttons.map((button) => button.dataset.action)).toEqual(["keep", "retry", "discard"]);
    expect(buttons.map((button) => button.textContent)).toEqual(["Keep mine", "Retry as-is", "Discard"]);
    expect(buttons[2].dataset.destructive).toBe("true");
    for (const button of buttons) expect(button.getAttribute("aria-describedby")).toBeTruthy();

    buttons[0].click();
    buttons[1].click();
    buttons[2].click();
    expect(actions).toEqual(["keep", "retry", "discard"]);
  });

  it("renders payload text as text, never as markup", async () => {
    const harness = createHarness();
    await harness.outbox.enqueue({
      method: "POST",
      url: "/x",
      body: { text: '<img src=x onerror="alert(1)">' },
    });
    harness.respond({ status: 409, body: { message: "<script>alert(1)</script>" } });
    await harness.outbox.drain();
    const [item] = await harness.outbox.conflicts();
    const card = renderConflictCard(document, buildConflictView(item)!, () => {});

    expect(card.querySelector("img")).toBeNull();
    expect(card.querySelector("script")).toBeNull();
    // Summaries are JSON-escaped text nodes, not parsed markup.
    expect(card.textContent).toContain("<img src=x onerror=");
    expect(card.textContent).toContain("alert(1)");
    expect(card.textContent).toContain("<script>alert(1)</script>");
  });
});
