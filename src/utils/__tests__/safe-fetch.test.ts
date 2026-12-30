import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { safeFetch } from "../safe-fetch.js";

const target = { hostname: "127.0.0.1", addresses: [{ address: "127.0.0.1", family: 4 }] };

describe("safeFetch error codes", () => {
  let server: Server | undefined;

  afterEach(async () => {
    if (!server) return;
    server.closeAllConnections();
    await new Promise<void>((resolve) => server!.close(() => resolve()));
    server = undefined;
  });

  async function silentServer(): Promise<number> {
    server = createServer(() => {
      /* never respond */
    });
    await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
    return (server.address() as AddressInfo).port;
  }

  it("reports a socket timeout as code timeout", async () => {
    const port = await silentServer();
    await expect(
      safeFetch(`http://127.0.0.1:${port}/slow`, target, { timeoutMs: 50 }),
    ).rejects.toMatchObject({ name: "SafeFetchError", code: "timeout" });
  });

  it("reports an aborted signal as code aborted", async () => {
    const port = await silentServer();
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 50);
    await expect(
      safeFetch(`http://127.0.0.1:${port}/slow`, target, { signal: controller.signal }),
    ).rejects.toMatchObject({ name: "SafeFetchError", code: "aborted" });
  });
});
