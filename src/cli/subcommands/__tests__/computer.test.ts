/**
 * Tests for `dirgha computer ...` with the fake Savvy client.
 *
 * stdout is captured, so the command takes its agent-safe JSON-envelope
 * path by default; human output is covered through the usage/help checks.
 */

import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ApprovalBus } from "../../../kernel/types.js";
import { createFakeSavvyClient, type FakeSavvyTaskClient } from "../../../savvy/bridge.js";
import { createComputerSubcommand } from "../computer.js";
import { findSubcommandManifest, loadSubcommand } from "../index.js";

class RecordingBus implements ApprovalBus {
  readonly requests: Array<{ tool: string; summary: string }> = [];
  response: "approve" | "deny" = "approve";

  requiresApproval(): boolean {
    return true;
  }

  async request(req: { id: string; tool: string; summary: string }) {
    this.requests.push({ tool: req.tool, summary: req.summary });
    return this.response;
  }
}

interface Captured {
  code: number;
  out: string;
  err: string;
}

async function run(
  argv: string[],
  deps: Parameters<typeof createComputerSubcommand>[0] = {},
): Promise<Captured> {
  const out: string[] = [];
  const err: string[] = [];
  const so = vi.spyOn(process.stdout, "write").mockImplementation((chunk: unknown) => {
    out.push(String(chunk));
    return true;
  });
  const se = vi.spyOn(process.stderr, "write").mockImplementation((chunk: unknown) => {
    err.push(String(chunk));
    return true;
  });
  try {
    const code = await createComputerSubcommand(deps).run(argv, { cwd: process.cwd() });
    return { code, out: out.join(""), err: err.join("") };
  } finally {
    so.mockRestore();
    se.mockRestore();
  }
}

function jsonLine(out: string): Record<string, any> {
  const lines = out.split("\n").filter((line) => line.trim() !== "");
  expect(lines).toHaveLength(1);
  return JSON.parse(lines[0]!) as Record<string, any>;
}

const scratch: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("dirgha computer subcommand", () => {
  it("is registered in the lazy manifest", async () => {
    expect(findSubcommandManifest("computer")?.name).toBe("computer");
    expect((await loadSubcommand("computer"))?.name).toBe("computer");
  });

  it("--help prints usage without touching the engine", async () => {
    const fake = createFakeSavvyClient();
    const { code, out } = await run(["--help"], { client: fake });
    expect(code).toBe(0);
    expect(out).toContain("usage: dirgha computer");
    expect(fake.calls).toHaveLength(0);
  });

  it("status reports health and capabilities as a JSON envelope", async () => {
    const fake = createFakeSavvyClient();
    const { code, out } = await run(["status", "--json"], { client: fake });
    expect(code).toBe(0);
    const body = jsonLine(out);
    expect(body.ok).toBe(true);
    expect(body.data.health.available).toBe(true);
    expect(body.data.capabilities.taskControl).toBe(true);
  });

  it("status reports an unavailable engine honestly with exit code 1", async () => {
    const fake = createFakeSavvyClient({
      health: { available: false, reason: "no Savvy engine at savvy" },
    });
    const { code, out } = await run(["status", "--json"], { client: fake });
    expect(code).toBe(1);
    const body = jsonLine(out);
    expect(body.ok).toBe(true);
    expect(body.data.health).toMatchObject({
      available: false,
      reason: "no Savvy engine at savvy",
    });
  });

  it("refuses unattended approval for mutating verbs in JSON mode", async () => {
    const fake = createFakeSavvyClient();
    const { code, out } = await run(["start", "open", "settings", "--json"], { client: fake });
    expect(code).toBe(1);
    const body = jsonLine(out);
    expect(body.ok).toBe(false);
    expect(body.error.code).toBe("APPROVAL_REQUIRED");
    expect(fake.calls).not.toContain("startTask");
  });

  it("starts, injects, pauses and stops through the approval gate", async () => {
    const fake = createFakeSavvyClient();
    const bus = new RecordingBus();
    const started = await run(["start", "open", "settings", "--target", "desktop", "--json"], {
      client: fake,
      approvalBus: bus,
    });
    expect(started.code).toBe(0);
    const taskId = jsonLine(started.out).data.taskId as string;
    expect(bus.requests.map((r) => r.tool)).toEqual(["savvy_start_task"]);

    const injected = await run(["inject", taskId, "click", "save", "--json"], {
      client: fake,
      approvalBus: bus,
    });
    expect(injected.code).toBe(0);
    expect(bus.requests.map((r) => r.tool)).toEqual(["savvy_start_task", "savvy_inject"]);

    const paused = await run(["pause", taskId, "--json"], { client: fake, approvalBus: bus });
    expect(jsonLine(paused.out).data.phase).toBe("paused");
    const stopped = await run(["stop", taskId, "--json"], { client: fake, approvalBus: bus });
    expect(jsonLine(stopped.out).data.phase).toBe("stopped");
    expect(bus.requests).toHaveLength(2);
  });

  it("reports a denied approval and does not dispatch", async () => {
    const fake = createFakeSavvyClient();
    const bus = new RecordingBus();
    bus.response = "deny";
    const { code, out } = await run(["start", "open settings", "--json"], {
      client: fake,
      approvalBus: bus,
    });
    expect(code).toBe(1);
    expect(jsonLine(out).error.code).toBe("APPROVAL_DENIED");
    expect(fake.calls).not.toContain("startTask");
  });

  it("gates approving an engine request but not denying it", async () => {
    const fake = createFakeSavvyClient();
    const bus = new RecordingBus();
    const task = await fake.startTask({ intent: "fill invoice" });
    fake.emitApprovalRequest(task.taskId, {
      id: "a-1",
      action: "submit payment",
      risk: "spend",
      summary: "Submit payment of $40",
    });
    const denied = await run(["respond", task.taskId, "a-1", "deny", "--json"], {
      client: fake,
      approvalBus: bus,
    });
    expect(denied.code).toBe(0);
    expect(bus.requests).toHaveLength(0);

    const approved = await run(["respond", task.taskId, "a-1", "approve", "--json"], {
      client: fake,
      approvalBus: bus,
    });
    expect(approved.code).toBe(0);
    expect(bus.requests.map((r) => r.tool)).toEqual(["savvy_approve_action"]);
  });

  it("returns redacted events and saves a screenshot with --out", async () => {
    const fake: FakeSavvyTaskClient = createFakeSavvyClient();
    const task = await fake.startTask({ intent: "fill invoice" });
    fake.emitEvent(task.taskId, "log", "typed password=hunter2secret");
    fake.addScreenshot(task.taskId, {
      id: "s-1",
      mediaType: "image/png",
      data: new Uint8Array([0x89, 0x50, 0x4e, 0x47]),
      width: 10,
      height: 20,
      capturedAt: null,
    });
    const events = await run(["events", task.taskId, "--json"], { client: fake });
    const body = jsonLine(events.out);
    expect(JSON.stringify(body)).not.toContain("hunter2secret");
    expect(
      body.data.events.some((event: { message: string }) =>
        event.message.includes("[REDACTED]"),
      ),
    ).toBe(true);

    const dir = mkdtempSync(join(tmpdir(), "computer-shot-"));
    scratch.push(dir);
    const outPath = join(dir, "shot.png");
    const shot = await run(["screenshot", task.taskId, "--out", outPath, "--json"], {
      client: fake,
    });
    expect(shot.code).toBe(0);
    expect(jsonLine(shot.out).data.savedTo).toBe(outPath);
    expect([...readFileSync(outPath)]).toEqual([0x89, 0x50, 0x4e, 0x47]);
  });

  it("surfaces engine unavailable with a hint on read verbs", async () => {
    const fake = createFakeSavvyClient({
      health: { available: false, reason: "no Savvy engine at savvy" },
    });
    const { code, out } = await run(["events", "t-1", "--json"], { client: fake });
    expect(code).toBe(1);
    const body = jsonLine(out);
    expect(body.ok).toBe(false);
    expect(body.error.code).toBe("ENGINE_UNAVAILABLE");
    expect(body.error.hint).toContain("pip install dirgha-savvy");
  });

  it("rejects unknown verbs and malformed respond decisions", async () => {
    const fake = createFakeSavvyClient();
    const unknown = await run(["fly", "--json"], { client: fake });
    expect(unknown.code).toBe(1);
    expect(jsonLine(unknown.out).error.code).toBe("INVALID_ARGUMENT");
    const badDecision = await run(["respond", "t-1", "a-1", "maybe", "--json"], { client: fake });
    expect(badDecision.code).toBe(1);
    expect(jsonLine(badDecision.out).error.code).toBe("INVALID_ARGUMENT");
  });
});
