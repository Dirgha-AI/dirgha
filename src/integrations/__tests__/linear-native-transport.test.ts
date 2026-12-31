import { describe, expect, it, vi } from "vitest";
import { createNativeLinearSessionHandler } from "../linear-assistant.js";
import {
  createLinearAgentServer,
  createLinearAgentWebhookHandler,
  signLinearWebhook,
  type LinearActivityContent,
  type LinearAgentClient,
  type LinearAgentSessionEvent,
} from "../linear-agent.js";

const secret = "test-webhook-secret";
const now = 1_800_000_000_000;
const event: LinearAgentSessionEvent = {
  type: "AgentSessionEvent", action: "created", webhookTimestamp: now,
  webhookId: "delivery-one",
  agentSession: { id: "session-one", promptContext: "Reply to the owner" },
};
function client() {
  const activities: LinearActivityContent[] = [];
  return {
    activities,
    client: {
      async createActivity(input: { content: LinearActivityContent }) { activities.push(input.content); },
      async updateSession() {},
      async createSessionOnIssue() { return { sessionId: "s" }; },
      async createSessionOnComment() { return { sessionId: "s" }; },
    } as LinearAgentClient,
  };
}
function signed(body: string, delivery?: string) {
  return { "content-type": "application/json", "linear-timestamp": String(now), "linear-signature": signLinearWebhook(body, secret), ...(delivery ? { "linear-delivery": delivery } : {}) };
}
async function serve(options: Parameters<typeof createLinearAgentServer>[0]) {
  const server = createLinearAgentServer({ ...options, host: "127.0.0.1", port: 0, now: options.now ?? (() => now) });
  const address = await server.listen();
  return { ...server, url: `http://127.0.0.1:${address.port}/webhook` };
}

describe("native Linear verified transport", () => {
  it("deduplicates in-flight and completed signed webhook deliveries", async () => {
    const { client: tracker, activities } = client();
    const onSession = vi.fn(async () => ({ summary: "One actual answer" }));
    const handler = createLinearAgentWebhookHandler({ secret, now: () => now, client: tracker, onSession });
    const rawBody = JSON.stringify(event);
    const request = { headers: signed(rawBody), rawBody };
    const first = handler(request);
    expect((await first.result!)?.replayed).toBeUndefined();
    const second = handler(request);
    expect(second.body).toEqual({ ok: true, accepted: true, replayed: true });
    expect((await second.result!)?.replayed).toBe(true);
    expect(onSession).toHaveBeenCalledOnce();
    expect(activities).toHaveLength(2);

    const third = handler(request);
    expect((await third.result!)?.replayed).toBe(true);
    expect(onSession).toHaveBeenCalledOnce();
    expect(activities).toHaveLength(2);

    const bad = handler({ ...request, headers: { "linear-signature": "0".repeat(64) } });
    expect(bad.status).toBe(401);
    expect(onSession).toHaveBeenCalledOnce();
  });

  it("deduplicates across the real server without repeating a model turn", async () => {
    const { client: tracker } = client();
    let release!: () => void;
    const onSession = vi.fn(() => new Promise<{ summary: string }>((resolve) => { release = () => resolve({ summary: "Done once" }); }));
    const results: unknown[] = [];
    const receiver = await serve({ secret, client: tracker, onSession, onResult: (result) => results.push(result), replayRetentionMs: 1000 });
    const body = JSON.stringify(event);
    try {
      const initial = await fetch(receiver.url, { method: "POST", headers: signed(body), body });
      expect(initial.status).toBe(200);
      await vi.waitFor(() => expect(onSession).toHaveBeenCalledOnce());
      const replay = await fetch(receiver.url, { method: "POST", headers: signed(body), body });
      expect(await replay.json()).toEqual({ ok: true, accepted: true, replayed: true });
      release();
      await vi.waitFor(() => expect(results).toHaveLength(2));
      const completedRetry = await fetch(receiver.url, { method: "POST", headers: signed(body), body });
      expect((await completedRetry.json() as { replayed?: boolean }).replayed).toBe(true);
      await vi.waitFor(() => expect(results).toHaveLength(3));
      expect(onSession).toHaveBeenCalledOnce();
    } finally { await receiver.close(); }
  });

  it("delivers stopped to the native listener without a success response", async () => {
    const { client: tracker, activities } = client();
    let reject!: (error: Error) => void;
    const runner = vi.fn((request: { signal: AbortSignal }) => {
      request.signal.addEventListener("abort", () => reject(new Error("cancelled")), { once: true });
      return new Promise<string>((_resolve, r) => { reject = r; });
    });
    const native = createNativeLinearSessionHandler({ runner });
    const receiver = await serve({ secret, client: tracker, onSession: native.onSession, onStop: native.stop });
    const created = JSON.stringify(event);
    try {
      await fetch(receiver.url, { method: "POST", headers: signed(created), body: created });
      await vi.waitFor(() => expect(runner).toHaveBeenCalledOnce());
      const stopped = JSON.stringify({ ...event, action: "stopped", webhookId: "different-stop-delivery" });
      const response = await fetch(receiver.url, { method: "POST", headers: signed(stopped), body: stopped });
      expect(response.status).toBe(200);
      await receiver.close();
      expect(activities.map((item) => item.type)).not.toContain("response");
    } finally {
      await native.close();
      await receiver.close();
    }
  });

  it("drains pending activity publishing before server close returns", async () => {
    const published: string[] = [];
    const tracker = {
      async createActivity(input: { content: LinearActivityContent }) {
        await new Promise((resolve) => setTimeout(resolve, 15));
        published.push(input.content.type);
      },
      async updateSession() {},
      async createSessionOnIssue() { return { sessionId: "s" }; },
      async createSessionOnComment() { return { sessionId: "s" }; },
    } as LinearAgentClient;
    const receiver = await serve({ secret, client: tracker, onSession: async () => ({ summary: "Drained" }) });
    const body = JSON.stringify(event);
    await fetch(receiver.url, { method: "POST", headers: signed(body), body });
    await receiver.close();
    expect(published).toEqual(["thought", "response"]);
  });
});
