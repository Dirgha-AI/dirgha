import { describe, expect, it, vi } from "vitest";
import { createLinearAgentSubcommand } from "../linear-agent.js";
import type { LinearAssistantRunRequest } from "../../../integrations/linear-assistant.js";

function output() {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const out = vi.spyOn(process.stdout, "write").mockImplementation((chunk: unknown) => { stdout.push(String(chunk)); return true; });
  const err = vi.spyOn(process.stderr, "write").mockImplementation((chunk: unknown) => { stderr.push(String(chunk)); return true; });
  return { text: () => stdout.join(""), error: () => stderr.join(""), restore: () => { out.mockRestore(); err.mockRestore(); } };
}

function command() {
  const requests: LinearAssistantRunRequest[] = [];
  const fetchImpl = vi.fn(async () => { throw new Error("offline test must not contact Linear"); });
  const sub = createLinearAgentSubcommand({
    env: {},
    fetchImpl: fetchImpl as unknown as typeof fetch,
    assistantRunner: async (request) => {
      requests.push(request);
      await request.onActivity({ type: "action", tool: "test_observation", body: "Observed" });
      return "Native answer";
    },
  });
  return { sub, requests, fetchImpl };
}

describe("linear-agent native assistant CLI", () => {
  it("returns a native answer with read-only defaults", async () => {
    const { sub, requests, fetchImpl } = command();
    const captured = output();
    try {
      expect(await sub.run(["ask", "--json", "What is this project?"], { cwd: process.cwd() })).toBe(0);
      expect(requests).toHaveLength(1);
      expect(requests[0]!.prompt).toBe("What is this project?");
      expect(captured.text()).toContain('"dry_run": true');
      expect(captured.text()).toContain("Native answer");
      expect(fetchImpl).not.toHaveBeenCalled();
    } finally { captured.restore(); }
  });

  it("parses summary, draft and action modes and forwards gated permissions", async () => {
    for (const mode of ["summary", "draft", "action"] as const) {
      const { sub, requests } = command();
      const captured = output();
      try {
        const args = ["ask", "--mode", mode, "--execute", "--allow-network", "--json", "Do the requested work"];
        expect(await sub.run(args, { cwd: process.cwd() })).toBe(0);
        expect(requests).toHaveLength(1);
        expect(requests[0]!.mode).toBe(mode);
        const body = JSON.parse(captured.text());
        expect(body.mode).toBe(mode);
        expect(body.dry_run).toBe(mode !== "action");
        expect(body.permissions).toEqual({
          execute: mode === "action",
          network: true,
        });
      } finally { captured.restore(); }
    }
  });

  it("forces --dry-run network off even beside explicit action flags", async () => {
    const { sub, requests, fetchImpl } = command();
    const captured = output();
    try {
      expect(await sub.run(["ask", "--mode", "action", "--execute", "--allow-network", "--dry-run", "--json", "Post this"], { cwd: process.cwd() })).toBe(0);
      const body = JSON.parse(captured.text());
      expect(body.dry_run).toBe(true);
      expect(body.permissions).toEqual({ execute: true, network: false });
      expect(requests).toHaveLength(1);
      expect(fetchImpl).not.toHaveBeenCalled();
    } finally { captured.restore(); }
  });

  it("reports validation and model failures without contacting Linear", async () => {
    const { sub, fetchImpl } = command();
    const badMode = output();
    try {
      expect(await sub.run(["ask", "--mode", "invalid", "Do this"], { cwd: process.cwd() })).toBe(1);
      expect(badMode.error()).toContain("--mode must be one of");
    } finally { badMode.restore(); }
    const missing = createLinearAgentSubcommand({ env: {} });
    const empty = output();
    try {
      expect(await missing.run(["ask"], { cwd: process.cwd() })).toBe(1);
      expect(empty.error()).toContain("requires a prompt");
    } finally { empty.restore(); }
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});
