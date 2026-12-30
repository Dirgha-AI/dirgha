import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { gpuSubcommand } from "../gpu.js";
import { assertHermeticHome, capture } from "./capture-stdio.js";

assertHermeticHome();

const dirs: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  while (dirs.length > 0) await rm(dirs.pop()!, { recursive: true, force: true });
});

describe("dirgha gpu", () => {
  it("prints the command help by default and with --help", async () => {
    const none = await capture(() => gpuSubcommand.run([], { cwd: process.cwd() }));
    expect(none.code).toBe(0);
    expect(none.out).toContain("Open GPU Cloud Market");

    const help = await capture(() => gpuSubcommand.run(["--help"], { cwd: process.cwd() }));
    expect(help.code).toBe(0);
    expect(help.out).toContain("dirgha gpu <command>");
  });

  it("lists registered providers as JSON and as text", async () => {
    const json = await capture(() =>
      gpuSubcommand.run(["providers", "--json"], { cwd: process.cwd() }),
    );
    expect(json.code).toBe(0);
    const parsed = JSON.parse(json.out) as { providers: Array<{ id: string }> };
    expect(parsed.providers.length).toBeGreaterThan(0);
    expect(parsed.providers.every((provider) => typeof provider.id === "string")).toBe(true);

    const text = await capture(() => gpuSubcommand.run(["providers"], { cwd: process.cwd() }));
    expect(text.code).toBe(0);
    expect(text.out).toContain("Registered GPU Cloud Providers");
  });

  it("sets and reads the GPU budget cap", async () => {
    const set = await capture(() => gpuSubcommand.run(["budget", "25"], { cwd: process.cwd() }));
    expect(set.code).toBe(0);
    expect(set.out).toContain("$25.00");

    const read = await capture(() => gpuSubcommand.run(["budget", "--json"], { cwd: process.cwd() }));
    expect(read.code).toBe(0);
    const parsed = JSON.parse(read.out) as { budgetUsd: number; lifetimeSpendUsd: number };
    expect(typeof parsed.budgetUsd).toBe("number");
    expect(parsed.lifetimeSpendUsd).toBeGreaterThanOrEqual(0);

    const invalid = await capture(() => gpuSubcommand.run(["budget", "abc"], { cwd: process.cwd() }));
    expect(invalid.code).toBe(1);
    expect(invalid.err).toContain("non-negative USD number");
  });

  it("lists tracked jobs as JSON", async () => {
    const { code, out } = await capture(() =>
      gpuSubcommand.run(["jobs", "--json"], { cwd: process.cwd() }),
    );
    expect(code).toBe(0);
    const parsed = JSON.parse(out) as { jobs: unknown[]; lifetimeSpendUsd: number };
    expect(Array.isArray(parsed.jobs)).toBe(true);
    expect(parsed.lifetimeSpendUsd).toBeGreaterThanOrEqual(0);
  });

  it("rejects a missing manifest path and an unknown custom provider", async () => {
    const missing = await capture(() => gpuSubcommand.run(["certify"], { cwd: process.cwd() }));
    expect(missing.code).toBe(1);
    expect(missing.err).toContain("Usage: dirgha gpu certify");

    const dir = await mkdtemp(join(tmpdir(), "dirgha-gpu-cli-"));
    dirs.push(dir);
    const badManifest = await capture(() =>
      gpuSubcommand.run(["certify", join(dir, "nope.json")], { cwd: dir }),
    );
    expect(badManifest.code).toBe(1);
    expect(badManifest.err).toContain("Failed to read JSON manifest");

    const remove = await capture(() =>
      gpuSubcommand.run(["remove", "no-such-provider"], { cwd: process.cwd() }),
    );
    expect(remove.code).toBe(1);
    expect(remove.err).toContain('Custom provider "no-such-provider" not found');
  });
});
