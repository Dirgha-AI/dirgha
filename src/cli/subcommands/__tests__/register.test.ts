import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { registerSubcommand } from "../register.js";
import { capture } from "./capture-stdio.js";

const dirs: string[] = [];

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "dirgha-register-cli-"));
  dirs.push(dir);
  return dir;
}

const MANIFEST = `apiVersion: dirgha/v1
kind: Agent
metadata:
  name: demo-agent
  version: 1.2.3
spec:
  capabilities: [text-generation, autonomous]
  pricing:
    per_call_usdc: 0.01
`;

afterEach(async () => {
  vi.restoreAllMocks();
  while (dirs.length > 0) await rm(dirs.pop()!, { recursive: true, force: true });
});

describe("dirgha register", () => {
  it("prints usage for --help", async () => {
    const { code, out } = await capture(() => registerSubcommand.run(["--help"], { cwd: process.cwd() }));
    expect(code).toBe(0);
    expect(out).toContain("dirgha register --dry-run");
  });

  it("fails when the manifest file is missing", async () => {
    const dir = await tempDir();
    const { code, err } = await capture(() =>
      registerSubcommand.run(["--dry-run"], { cwd: dir }),
    );
    expect(code).toBe(1);
    expect(err).toContain(`Cannot read manifest at ${join(dir, "dirgha-agent.yaml")}`);
  });

  it("validates a dirgha-agent.yaml manifest in dry-run mode without any network call", async () => {
    const dir = await tempDir();
    await writeFile(join(dir, "dirgha-agent.yaml"), MANIFEST, "utf8");
    const fetchSpy = vi.spyOn(globalThis, "fetch");

    const { code, out } = await capture(() =>
      registerSubcommand.run(["--dry-run", "--gateway", "https://registry.example"], { cwd: dir }),
    );
    expect(code).toBe(0);
    expect(out).toContain("dry-run — manifest validated");
    expect(out).toContain('"name": "demo-agent"');
    expect(out).toContain('"version": "1.2.3"');
    expect(out).toContain("Would POST to: https://registry.example/api/registry/agents");
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("rejects an invalid manifest", async () => {
    const dir = await tempDir();
    await writeFile(
      join(dir, "dirgha-agent.yaml"),
      "apiVersion: dirgha/v1\nkind: Agent\nmetadata:\n  name: Bad Name\n  version: nope\nspec:\n  capabilities: []\n",
      "utf8",
    );
    const { code, err } = await capture(() => registerSubcommand.run(["--dry-run"], { cwd: dir }));
    expect(code).toBe(1);
    expect(err).toContain("Invalid manifest:");
  });

  it("reads a custom manifest path", async () => {
    const dir = await tempDir();
    const path = join(dir, "custom-agent.yaml");
    await writeFile(path, MANIFEST, "utf8");
    const { code, out } = await capture(() =>
      registerSubcommand.run(["--dry-run", "--manifest", path], { cwd: dir }),
    );
    expect(code).toBe(0);
    expect(out).toContain("demo-agent");
  });
});
