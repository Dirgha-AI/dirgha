import { afterEach, describe, expect, it } from "vitest";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HostClient, HostRemoteRefusedError, isLoopback } from "../host-client.js";

const directories: string[] = [];

async function manifestFor(listen: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "dirgha-host-remote-"));
  directories.push(dir);
  const path = join(dir, "manifest.json");
  await writeFile(
    path,
    JSON.stringify({
      schema: "dirgha.host.manifest/v1",
      host: {
        schema: "dirgha.host/v1",
        id: "host-remote",
        public_key_hex: "ab".repeat(32),
        capabilities: ["run"],
        manifest_path: join(dir, "host.json"),
      },
      listen,
      ledger_path: join(dir, "ledger.jsonl"),
      client_key_path: join(dir, "client.key"),
      public_key_path: join(dir, "host.pub"),
      authorized_signer_public_keys: [],
      key_sealing: "dpapi-user",
    }),
    "utf8",
  );
  return path;
}

afterEach(async () => {
  while (directories.length > 0) {
    await rm(directories.pop()!, { recursive: true, force: true });
  }
});

const POLICY = { rules: [{ ruleId: "HOST-EXEC-01", hosts: ["host-remote"] as string[] }] };

describe("host client remote policy", () => {
  it("keeps loopback as the default path", async () => {
    const manifestPath = await manifestFor("127.0.0.1:7420");
    const client = new HostClient({ policy: POLICY, manifests: { "host-remote": manifestPath } });

    const grant = await client.grant("host-remote");
    expect(grant.remote).toBeUndefined();
    expect(grant.ruleId).toBe("HOST-EXEC-01");
  });

  it("refuses a non-loopback host until remote is enabled", async () => {
    const manifestPath = await manifestFor("10.0.0.5:7420");
    const client = new HostClient({ policy: POLICY, manifests: { "host-remote": manifestPath } });

    const failure = await client.grant("host-remote").catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(HostRemoteRefusedError);
    expect((failure as HostRemoteRefusedError).code).toBe("HOST-REMOTE-NOT-ENABLED");
    expect((failure as Error).message).toContain("10.0.0.5:7420");
  });

  it("refuses an unpinned remote host even when remote is enabled", async () => {
    const manifestPath = await manifestFor("10.0.0.5:7420");
    const client = new HostClient({
      policy: POLICY,
      manifests: { "host-remote": manifestPath },
      allowRemote: true,
    });

    const failure = await client.grant("host-remote").catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(HostRemoteRefusedError);
    expect((failure as HostRemoteRefusedError).code).toBe("HOST-KEY-UNPINNED");
  });

  it("carries the pinned fingerprint into a remote grant", async () => {
    const manifestPath = await manifestFor("10.0.0.5:7420");
    const client = new HostClient({
      policy: POLICY,
      manifests: { "host-remote": manifestPath },
      allowRemote: true,
      remoteFingerprints: { "host-remote": "12345678-12345678-12345678-12345678" },
    });

    const grant = await client.grant("host-remote");
    expect(grant.remote).toEqual({ channelFingerprint: "12345678-12345678-12345678-12345678" });
  });

  it("still refuses a host no rule names, before any transport question", async () => {
    const manifestPath = await manifestFor("10.0.0.5:7420");
    const client = new HostClient({
      policy: { rules: [{ ruleId: "HOST-EXEC-01", hosts: ["someone-else"] }] },
      manifests: { "host-remote": manifestPath },
      allowRemote: true,
    });

    await expect(client.grant("host-remote")).rejects.toThrow(/HOST-SCOPE-NO-RULE/);
  });

  it("recognises only address literals as loopback", () => {
    expect(isLoopback("127.0.0.1:7420")).toBe(true);
    expect(isLoopback("localhost:7420")).toBe(true);
    expect(isLoopback("[::1]:7420")).toBe(true);
    expect(isLoopback("127.0.0.1.example.com:7420")).toBe(false);
    expect(isLoopback("0.0.0.0:7420")).toBe(false);
  });
});
