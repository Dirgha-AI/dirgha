import { afterEach, describe, expect, it, vi } from "vitest";

const startWebServer = vi.fn();

vi.mock("../../../web/server.js", () => ({
  startWebServer: (...args: unknown[]) => startWebServer(...args),
}));

import { webSubcommand } from "../web.js";
import { capture } from "./capture-stdio.js";

afterEach(() => {
  vi.restoreAllMocks();
  startWebServer.mockReset();
});

describe("dirgha web", () => {
  it("prints usage for --help without starting a server", async () => {
    const { code, out } = await capture(() => webSubcommand.run(["--help"], { cwd: process.cwd() }));
    expect(code).toBe(0);
    expect(out).toContain("dirgha web [--port=<n>]");
    expect(startWebServer).not.toHaveBeenCalled();
  });

  it("reports a startup failure with exit code 1", async () => {
    startWebServer.mockRejectedValueOnce(new Error("port in use"));
    const { code, err } = await capture(() => webSubcommand.run([], { cwd: process.cwd() }));
    expect(code).toBe(1);
    expect(err).toContain("failed to start dashboard: port in use");
  });

  it("passes a requested port and prints the URL, then exits on SIGINT", async () => {
    const close = vi.fn(async () => undefined);
    startWebServer.mockResolvedValueOnce({ url: "http://127.0.0.1:9000", close });

    const pending = capture(() => webSubcommand.run(["--port=9000", "--json"], { cwd: process.cwd() }));
    await new Promise((resolve) => setTimeout(resolve, 10));
    process.emit("SIGINT");
    const { code, out } = await pending;

    expect(startWebServer).toHaveBeenCalledWith({ port: 9000 });
    expect(code).toBe(0);
    expect(JSON.parse(out.trim())).toEqual({
      url: "http://127.0.0.1:9000",
      pages: ["/", "/cost", "/ledger"],
    });
    expect(close).toHaveBeenCalled();
  });
});
