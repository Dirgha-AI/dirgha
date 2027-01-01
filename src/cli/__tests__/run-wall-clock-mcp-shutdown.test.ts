// SPDX-License-Identifier: Apache-2.0
import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { StdioTransport } from "../../mcp/transport.js";

const temps: string[] = [];
const pids = new Set<number>();
afterEach(async () => {
  for (const pid of pids) {
    try { process.kill(pid, "SIGKILL"); } catch { /* child already exited */ }
  }
  pids.clear();
  await Promise.all(temps.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function server(ignoreTerm: boolean): Promise<{ transport: StdioTransport; file: string; pid: () => Promise<number> }> {
  const dir = await mkdtemp(join(process.env.RUNNER_TEMP ?? tmpdir(), "dirgha-mcp-stop-"));
  temps.push(dir);
  const file = join(dir, "lifecycle");
  const script = `
    const fs = require("node:fs"); const file = process.argv[1];
    const keepAlive = setInterval(() => {}, 1000);
    const record = (e) => fs.appendFileSync(file, e + "\\n");
    process.on("SIGTERM", () => {
      record("sigterm");
      ${ignoreTerm ? "process.stdin.resume();" : 'setTimeout(() => { record("will-exit"); clearInterval(keepAlive); process.exit(0); }, 100);'}
    });
    process.stdin.resume();
    // Report readiness only after the SIGTERM handler and keepalive are active.
    record("ready:" + process.pid);
  `;
  const transport = new StdioTransport({ command: process.execPath, args: ["-e", script, file] });
  const pid = async () => Number((await readFile(file, "utf8")).split("\n")[0]!.split(":")[1]);
  await vi.waitFor(async () => { const id = await pid(); expect(id).toBeGreaterThan(0); pids.add(id); });
  return { transport, file, pid };
}

describe.skipIf(process.platform === "win32")("MCP stdio shutdown settles actual children", () => {
  it("does not resolve close between SIGTERM and actual child exit", async () => {
    const { transport, file } = await server(false);
    const closing = transport.close();
    expect(transport.close()).toBe(closing);
    let closed = false;
    const close = closing.then(() => { closed = true; });
    await vi.waitFor(async () => expect(await readFile(file, "utf8")).toContain("sigterm"), { timeout: 2000 });
    expect(await readFile(file, "utf8")).not.toContain("will-exit");
    expect(closed).toBe(false);
    await close;
    expect(closed).toBe(true);
    expect(await readFile(file, "utf8")).toContain("will-exit");
  }, 5000);

  it("awaits SIGKILL after a SIGTERM-resistant child exceeds the grace bound", async () => {
    const { transport, file, pid } = await server(true);
    const id = await pid();
    const started = Date.now();
    await transport.close();
    expect(Date.now() - started).toBeGreaterThanOrEqual(200);
    expect(await readFile(file, "utf8")).toContain("sigterm");
    expect(() => process.kill(id, 0)).toThrow();
    pids.delete(id);
  }, 7000);
});
