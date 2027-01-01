/**
 * Headless shell boundary under real bubblewrap namespaces.
 *
 * The four bypass strings below walk past the literal string check in
 * src/safety/headless-policy.ts, so the only thing stopping them is the OS
 * sandbox the executor forces. With bubblewrap on the host they must fail
 * to read /etc/passwd and fail to reach a loopback listener; workspace
 * commands and `/usr/bin/env node --version` must still work. Hosts without
 * bubblewrap skip with the adapter's honest reason.
 */

import { afterAll, describe, expect, it } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:http";
import { BwrapSandbox } from "../bwrap.js";
import { createHeadlessPermissionEngine } from "../../headless-policy.js";
import { shellTool } from "../../../tools/shell.js";
import { createToolExecutor } from "../../../tools/exec.js";
import { createToolRegistry } from "../../../tools/registry.js";

const descriptor = await new BwrapSandbox().describe();
const integration = descriptor.available ? it : it.skip;

const dirs: string[] = [];
function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

function headlessExecutor(cwd: string) {
  const permission = createHeadlessPermissionEngine(cwd, { wasmLoader: null });
  return createToolExecutor({
    registry: createToolRegistry([shellTool]),
    cwd,
    sessionId: "headless-shell-boundary-test",
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
    permission,
  });
}

async function runShell(cwd: string, command: string) {
  const executor = headlessExecutor(cwd);
  return executor.execute(
    { id: "call-1", name: "shell", input: { command } },
    new AbortController().signal,
  );
}

describe("headless shell boundary (real bubblewrap)", () => {
  const PASSWD_BYPASSES = [
    'd=$(printf "\\057etc"); cat ${d}/passwd',
    'p=$(printf "\\057etc/passwd"); cat $p',
    'x="\\x2fetc"; cat ${x}/passwd',
  ];

  integration.each(PASSWD_BYPASSES)(
    "cannot read /etc/passwd through %j",
    async (command) => {
      const work = tempDir("dirgha-headless-bypass-");
      const result = await runShell(work, command);
      expect(result.content).toContain("[sandbox:");
      expect(result.content).not.toContain("root:");
      expect(result.content).not.toContain("Permission denied");
    },
  );

  integration(
    "cannot reach the network through the obfuscated curl string",
    async () => {
      const work = tempDir("dirgha-headless-net-");
      let hits = 0;
      const server = createServer((_req, res) => {
        hits += 1;
        res.end("canary");
      });
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      try {
        const command = `b=$(printf "\\143url"); $b http://127.0.0.1:${port}/canary`;
        const result = await runShell(work, command);
        expect(result.content).toContain("[sandbox:");
        expect(result.content).not.toContain("canary");
        expect(hits).toBe(0);
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    },
  );

  integration("workspace commands still work", async () => {
    const work = tempDir("dirgha-headless-work-");
    const result = await runShell(work, "echo tick > made.txt && cat made.txt");
    expect(result.content).toContain("[sandbox:");
    expect(result.content).toContain("tick");
    expect(readFileSync(join(work, "made.txt"), "utf8")).toBe("tick\n");
  });

  integration("/usr/bin/env node --version still works", async () => {
    const work = tempDir("dirgha-headless-node-");
    const result = await runShell(work, "/usr/bin/env node --version");
    expect(result.content).toContain("[sandbox:");
    expect(result.content).toContain(process.version);
  });

  integration("a host path outside the workspace is never written", async () => {
    const work = tempDir("dirgha-headless-write-");
    const hostTarget = "/tmp/dirgha-headless-should-not-write";
    rmSync(hostTarget, { force: true });
    const command = `t=$(printf "\\057tmp/dirgha-headless-should-not-write"); echo bad > $t`;
    const result = await runShell(work, command);
    expect(result.content).toContain("[sandbox:");
    expect(existsSync(hostTarget)).toBe(false);
    expect(result.content).not.toContain("Permission denied");
  });
});
