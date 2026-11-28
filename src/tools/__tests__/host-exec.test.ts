import { afterEach, describe, expect, it } from "vitest";
import { createServer, type Server, type IncomingMessage, type ServerResponse } from "node:http";
import {
  createPrivateKey,
  createPublicKey,
  randomBytes,
  sign as ed25519Sign,
  verify as ed25519Verify,
} from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ToolContext } from "../registry.js";
import { actionSigningMessage, hostExecTool, type HostObservationShape } from "../host-exec.js";

const ED25519_PKCS8_PREFIX = Buffer.from("302e020100300506032b657004220420", "hex");
const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");

function keypairFromSeed(seed: Buffer) {
  const privateKey = createPrivateKey({
    key: Buffer.concat([ED25519_PKCS8_PREFIX, seed]),
    format: "der",
    type: "pkcs8",
  });
  const spki = Buffer.from(createPublicKey(privateKey).export({ format: "der", type: "spki" }));
  const publicHex = spki.subarray(-32).toString("hex");
  const publicKey = createPublicKey({
    key: Buffer.concat([ED25519_SPKI_PREFIX, spki.subarray(-32)]),
    format: "der",
    type: "spki",
  });
  return { seed, publicHex, publicKey };
}

function context(signal: AbortSignal): ToolContext {
  return { cwd: tmpdir(), env: {}, sessionId: "host-exec-test", signal, sandbox: null, sandboxMode: "off" };
}

interface FakeHost {
  server: Server;
  listen: string;
  requests: number;
  validSignatures: number;
  close: () => Promise<void>;
}

/** An Action Execution Server stand-in that does exactly what `dirgha-hostd` promises: verify the
 *  signature against the registered key before answering, and never answer an unverified action. */
async function fakeHost(operatorPublicKey: ReturnType<typeof createPublicKey>, hostId: string): Promise<FakeHost> {
  const state: FakeHost = {
    server: createServer(),
    listen: "",
    requests: 0,
    validSignatures: 0,
    close: async () => {
      await new Promise<void>((resolve) => state.server.close(() => resolve()));
    },
  };
  state.server.on("request", (req: IncomingMessage, res: ServerResponse) => {
    let raw = "";
    req.on("data", (chunk) => {
      raw += chunk.toString();
    });
    req.on("end", () => {
      state.requests += 1;
      const envelope = JSON.parse(raw) as Parameters<typeof actionSigningMessage>[0] & { signature_hex: string };
      const ok = ed25519Verify(
        null,
        actionSigningMessage(envelope),
        operatorPublicKey,
        Buffer.from(envelope.signature_hex, "hex"),
      );
      if (!ok) {
        res.writeHead(403, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "SIGNATURE_MISMATCH" }));
        return;
      }
      state.validSignatures += 1;
      const observation: HostObservationShape = {
        action_id: envelope.action_id,
        host_id: hostId,
        verb: "run",
        containment: "none",
        exit_code: 0,
        stdout: "from-the-host\n",
        stderr: "",
        timed_out: false,
        duration_ms: 3,
        receipt: { seq: 0, action_id: envelope.action_id, host_id: hostId, entry_hash: "00".repeat(32) },
      };
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(observation));
    });
  });
  await new Promise<void>((resolve) => state.server.listen(0, "127.0.0.1", () => resolve()));
  const address = state.server.address();
  if (!address || typeof address === "string") throw new Error("no loopback address");
  state.listen = `127.0.0.1:${address.port}`;
  return state;
}

interface Fixture {
  dir: string;
  hostId: string;
  manifestPath: string;
  operator: ReturnType<typeof keypairFromSeed>;
  host: FakeHost;
}

const fixtures: Fixture[] = [];

async function fixture(options: { registerOperator?: boolean } = {}): Promise<Fixture> {
  const dir = await mkdtemp(join(tmpdir(), "dirgha-host-exec-"));
  const operator = keypairFromSeed(randomBytes(32));
  const identity = keypairFromSeed(randomBytes(32));
  const hostId = `host-${identity.publicHex.slice(0, 16)}`;
  const host = await fakeHost(operator.publicKey, hostId);

  const clientKeyPath = join(dir, "client.key");
  const pubkeyPath = join(dir, "host.pub");
  await writeFile(clientKeyPath, operator.seed.toString("hex"), "utf8");
  await writeFile(pubkeyPath, identity.publicHex, "utf8");
  const manifestPath = join(dir, "manifest.json");
  await writeFile(
    manifestPath,
    JSON.stringify({
      schema: "dirgha.host.manifest/v1",
      host: {
        schema: "dirgha.host/v1",
        id: hostId,
        public_key_hex: identity.publicHex,
        capabilities: ["run"],
        manifest_path: join(dir, "host.json"),
      },
      listen: host.listen,
      ledger_path: join(dir, "ledger.jsonl"),
      client_key_path: clientKeyPath,
      public_key_path: pubkeyPath,
      authorized_signer_public_keys: options.registerOperator === false ? [] : [operator.publicHex],
      key_sealing: "dpapi-user",
    }),
    "utf8",
  );

  const built = { dir, manifestPath, operator, host, hostId };
  fixtures.push(built);
  return built;
}

afterEach(async () => {
  while (fixtures.length > 0) {
    const fixture = fixtures.pop()!;
    await fixture.host.close();
    await rm(fixture.dir, { recursive: true, force: true });
  }
});

describe("host_exec", () => {
  it("signs an envelope the host verifies and returns its observation", async () => {
    const f = await fixture();
    const controller = new AbortController();
    const result = await hostExecTool.execute(
      { command: "echo anything", manifest_path: f.manifestPath },
      context(controller.signal),
    );

    expect(result.isError).toBe(false);
    expect(f.host.requests).toBe(1);
    expect(f.host.validSignatures).toBe(1);

    const body = JSON.parse(result.content) as Record<string, unknown>;
    expect(body.host_id).toBe(f.hostId);
    expect(body.containment).toBe("none");
    expect(body.stdout).toBe("from-the-host\n");
    expect(String(body.verify_with)).toContain("dirgha evidence verify --receipt");
  });

  it("refuses to act when the operator key is not registered with the host", async () => {
    const f = await fixture({ registerOperator: false });
    const result = await hostExecTool.execute(
      { command: "echo anything", manifest_path: f.manifestPath },
      context(new AbortController().signal),
    );

    expect(result.isError).toBe(true);
    expect(result.content).toContain("HOST_KEY_INVALID");
    expect(f.host.requests).toBe(0);
  });

  it("reports a host refusal instead of a success", async () => {
    const f = await fixture();
    const otherOperator = keypairFromSeed(randomBytes(32));
    await writeFile(join(f.dir, "client.key"), otherOperator.seed.toString("hex"), "utf8");
    const manifest = JSON.parse(await readFile(f.manifestPath, "utf8"));
    manifest.authorized_signer_public_keys = [f.operator.publicHex, otherOperator.publicHex];
    await writeFile(f.manifestPath, JSON.stringify(manifest), "utf8");

    const result = await hostExecTool.execute(
      { command: "echo anything", manifest_path: f.manifestPath },
      context(new AbortController().signal),
    );

    expect(result.isError).toBe(true);
    expect(result.content).toContain("HOST_ACTION_REFUSED (403)");
    expect(f.host.validSignatures).toBe(0);
  });

  it("requires a command", async () => {
    const f = await fixture();
    const result = await hostExecTool.execute({ manifest_path: f.manifestPath }, context(new AbortController().signal));
    expect(result.isError).toBe(true);
    expect(result.content).toBe("command is required");
  });
});
