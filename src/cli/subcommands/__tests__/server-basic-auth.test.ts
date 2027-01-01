/**
 * Basic-auth option for the shared control plane: `dirgha server -u/-p`
 * accepts HTTP Basic credentials alongside the bearer token, and flag
 * validation rejects a half-specified pair.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseFlags } from "../../flags.js";
import { startControlPlaneServer, type ControlPlaneServer } from "../../../daemon/server.js";
import type { DaemonRequest, DaemonResponse } from "../../../daemon/protocol.js";
import { serverSubcommand } from "../server.js";

const servers: ControlPlaneServer[] = [];
const dirs: string[] = [];

afterEach(async () => {
  while (servers.length > 0) await servers.pop()!.close();
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function stubDispatch(): (req: DaemonRequest) => Promise<DaemonResponse> {
  return async (req) => ({ jsonrpc: "2.0", id: req.id, result: { ok: true } });
}

describe("dirgha server basic auth", () => {
  it("parses -u/--username and -p/--password as value flags", () => {
    const short = parseFlags(["-u", "alice", "-p", "secret"]);
    expect(short.flags.u).toBe("alice");
    expect(short.flags.p).toBe("secret");
    const long = parseFlags(["--username", "alice", "--password", "secret"]);
    expect(long.flags.username).toBe("alice");
    expect(long.flags.password).toBe("secret");
  });

  it("accepts Basic credentials (and still accepts the bearer token)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "dirgha-basic-auth-"));
    dirs.push(dir);
    const control = await startControlPlaneServer({
      dispatch: stubDispatch(),
      token: "test-token",
      basicAuth: { username: "alice", password: "secret" },
      descriptorPath: join(dir, "serve.json"),
    });
    servers.push(control);

    const basic = `Basic ${Buffer.from("alice:secret").toString("base64")}`;
    const okRes = await fetch(`${control.url}/health`, {
      headers: { authorization: basic },
    });
    expect(okRes.status).toBe(200);

    const bearer = await fetch(`${control.url}/health`, {
      headers: { authorization: "Bearer test-token" },
    });
    expect(bearer.status).toBe(200);

    const wrong = await fetch(`${control.url}/health`, {
      headers: { authorization: `Basic ${Buffer.from("alice:wrong").toString("base64")}` },
    });
    expect(wrong.status).toBe(401);
  });

  it("rejects a half-specified username/password pair with exit 2", async () => {
    const err: string[] = [];
    const spy = vi.spyOn(process.stderr, "write").mockImplementation((chunk: unknown) => {
      err.push(String(chunk));
      return true;
    });
    try {
      const code = await serverSubcommand.run(["--username", "alice"], { cwd: process.cwd() });
      expect(code).toBe(2);
      expect(err.join("")).toContain("--username and --password must be given together");
    } finally {
      spy.mockRestore();
    }
  });
});
