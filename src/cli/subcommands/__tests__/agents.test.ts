import { describe, expect, it, vi, afterEach } from "vitest";
import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { runAgents } from "../agents.js";

async function project(): Promise<string> {
  return mkdtemp(join(tmpdir(), "dirgha-agents-cmd-"));
}

afterEach(() => {
  vi.restoreAllMocks();
});

const validAgent = `---
name: reviewer
description: Read-only review
tools: [fs_read]
---
Review the diff.
`;

describe("dirgha agents", () => {
  it("validates a clean project", async () => {
    const cwd = await project();
    vi.spyOn(process.stdout, "write").mockReturnValue(true);
    await mkdir(join(cwd, ".dirgha", "agents"), { recursive: true });
    await mkdir(join(cwd, ".dirgha", "commands"), { recursive: true });
    await writeFile(join(cwd, ".dirgha", "agents", "reviewer.md"), validAgent);
    await writeFile(
      join(cwd, ".dirgha", "commands", "fix.md"),
      "---\ndescription: Fix\n---\nFix it.\n",
    );
    await expect(runAgents(["validate"], { cwd })).resolves.toBe(0);
  });

  it("fails validation when a file is broken", async () => {
    const cwd = await project();
    await mkdir(join(cwd, ".dirgha", "agents"), { recursive: true });
    await writeFile(join(cwd, ".dirgha", "agents", "bad.md"), "no frontmatter\n");
    const write = vi.spyOn(process.stdout, "write").mockReturnValue(true);
    await expect(runAgents(["validate"], { cwd })).resolves.toBe(1);
    expect(write.mock.calls.map((call) => String(call[0])).join("")).toContain("invalid: 1 error");
  });

  it("lists agents as JSON", async () => {
    const cwd = await project();
    await mkdir(join(cwd, ".dirgha", "agents"), { recursive: true });
    await writeFile(join(cwd, ".dirgha", "agents", "reviewer.md"), validAgent);
    const write = vi.spyOn(process.stdout, "write").mockReturnValue(true);
    await expect(runAgents(["list", "--json"], { cwd })).resolves.toBe(0);
    const output = write.mock.calls.map((call) => String(call[0])).join("");
    const parsed = JSON.parse(output) as { agents: Array<{ name: string }> };
    expect(parsed.agents.map((agent) => agent.name)).toEqual(["reviewer"]);
  });

  it("renders an empty dashboard from the shared store", async () => {
    const cwd = await project();
    const write = vi.spyOn(process.stdout, "write").mockReturnValue(true);
    await expect(runAgents(["status"], { cwd })).resolves.toBe(0);
    expect(write.mock.calls.map((call) => String(call[0])).join("")).toContain(
      "No background agents.",
    );
  });

  it("requests a stop for a persisted run", async () => {
    const cwd = await project();
    const dir = join(homedir(), ".dirgha", "agents");
    await mkdir(dir, { recursive: true });
    await writeFile(
      join(dir, "runs.json"),
      JSON.stringify({
        version: 1,
        updatedAt: Date.now(),
        agents: [
          {
            id: "agt_live",
            name: "helper",
            task: "t",
            state: "running",
            tools: [],
            usage: { inputTokens: 0, outputTokens: 0 },
            lastLine: "working",
            createdAt: Date.now(),
            updatedAt: Date.now(),
          },
        ],
      }),
    );
    vi.spyOn(process.stdout, "write").mockReturnValue(true);
    await expect(runAgents(["stop", "agt_live"], { cwd })).resolves.toBe(0);
    await expect(runAgents(["stop", "agt_missing"], { cwd })).resolves.toBe(1);
  });

  it("prints help and rejects unknown verbs", async () => {
    const cwd = await project();
    vi.spyOn(process.stdout, "write").mockReturnValue(true);
    await expect(runAgents(["help"], { cwd })).resolves.toBe(0);
    await expect(runAgents(["nonsense"], { cwd })).resolves.toBe(1);
  });
});
