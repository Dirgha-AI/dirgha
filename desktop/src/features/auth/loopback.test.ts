// @vitest-environment node
/**
 * The loopback listener on real sockets: one callback, no parameter echoed to
 * the browser, a refused replay, and timeout/cancel as distinct failures.
 */

import { describe, expect, it } from "vitest";

import { createNodeLoopback } from "./loopbackNode";

describe("loopback listener", () => {
  it("serves exactly one callback and never echoes it", async () => {
    const listener = await createNodeLoopback({ timeoutMs: 2_000 });
    try {
      expect(listener.redirectUri).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/callback$/);

      const callback = listener.next();
      const response = await fetch(
        `${listener.redirectUri}?code=secret-code&state=secret-state`,
      );
      const body = await response.text();
      expect(body).not.toContain("secret-code");
      expect(body).not.toContain("secret-state");

      const request = await callback;
      expect(new URL(request.url).searchParams.get("code")).toBe("secret-code");

      const replay = await fetch(`${listener.redirectUri}?code=again`);
      expect(replay.status).toBe(409);
      expect(await replay.text()).not.toContain("again");
    } finally {
      await listener.close();
    }
  });

  it("times out and cancels as distinct failures", async () => {
    const slow = await createNodeLoopback({ timeoutMs: 30 });
    await expect(slow.next()).rejects.toMatchObject({ code: "loopback_timeout" });
    await slow.close();

    const cancelled = await createNodeLoopback({ timeoutMs: 2_000 });
    const waiting = cancelled.next();
    cancelled.cancel();
    await expect(waiting).rejects.toMatchObject({ code: "cancelled" });
    await cancelled.close();
  });
});
