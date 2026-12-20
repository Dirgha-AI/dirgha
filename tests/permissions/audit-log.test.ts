import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import {
  createDecisionAudit,
  recordFailClosed,
  redactResource,
  type DecisionAuditEntry,
} from "../../src/safety/decision-audit.js";
import { createToolExecutor } from "../../src/tools/exec.js";
import { createToolRegistry, type Tool } from "../../src/tools/registry.js";
import { createRuntimePermissionEngine } from "../../src/safety/lokahi-runtime.js";
import { PROFILE_PRESETS } from "../../src/safety/modules-config.js";
import { auditSubcommand } from "../../src/cli/subcommands/audit.js";

const dirs: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "dirgha-audit-test-"));
  dirs.push(dir);
  return dir;
}
afterEach(() => {
  vi.restoreAllMocks();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const baseEntry = (over: Partial<DecisionAuditEntry> = {}): DecisionAuditEntry => ({
  kind: "permission_decision",
  sessionId: "sess-1",
  callId: "call-1",
  tool: "shell",
  action: "exec",
  resource: "echo hello",
  decision: "allow",
  resolution: "policy",
  ruleIds: ["z-rule", "a-rule"],
  mode: "act",
  approvalMode: "ask",
  sandbox: { mode: "off", networkAllowed: false },
  writableRoots: ["/tmp/ws"],
  latencyMs: 3,
  ...over,
});

describe("decision audit entries", () => {
  it("redacts secret-like values and caps resource length", () => {
    const redacted = redactResource(
      'curl -H "Authorization: Bearer sk-abcdefghijk123456" "https://api.example.com?token=supersecret123&api_key=AKIAABCDEFGHIJKLMNOP"',
    );
    expect(redacted).not.toContain("sk-abcdefghijk123456");
    expect(redacted).not.toContain("supersecret123");
    expect(redacted).not.toContain("AKIAABCDEFGHIJKLMNOP");
    expect(redacted).toContain("[REDACTED]");
    const long = redactResource("x".repeat(1000), 64);
    expect(long.length).toBe(64);
    expect(long.endsWith("…")).toBe(true);
  });

  it("writes one append-only JSONL line per record via the audit writer", async () => {
    const audit = createDecisionAudit();
    const secret = "ghp_abcdefghijklmnopqrstuvwxyz0123456789";
    await audit.record(
      baseEntry({
        resource: `git push https://x-access-token:${secret}@github.com/a/b`,
        ruleIds: ["z-rule", "a-rule"],
      }),
    );
    await audit.record(baseEntry({ kind: "approval", callId: "call-2", promptOutcome: "approve_once" }));
    const file = join(homedir(), ".dirgha", "audit", "events.jsonl");
    const lines = readFileSync(file, "utf8").trim().split("\n");
    expect(lines).toHaveLength(2);
    const first = JSON.parse(lines[0]!) as Record<string, unknown>;
    expect(first.kind).toBe("permission_decision");
    expect(first.sessionId).toBe("sess-1");
    expect(first.tool).toBe("shell");
    expect(first.action).toBe("exec");
    expect(String(first.resource)).not.toContain(secret);
    expect(first.decision).toBe("allow");
    expect(first.resolution).toBe("policy");
    expect(first.ruleIds).toEqual(["a-rule", "z-rule"]);
    expect(first.mode).toBe("act");
    expect(first.approvalMode).toBe("ask");
    expect(first.sandbox).toEqual({ mode: "off", networkAllowed: false });
    expect(first.writableRoots).toEqual(["/tmp/ws"]);
    expect(typeof first.ts).toBe("string");
    const second = JSON.parse(lines[1]!) as Record<string, unknown>;
    expect(second.kind).toBe("approval");
    expect(second.promptOutcome).toBe("approve_once");
  });

  it("is parsed by the dirgha audit reader", async () => {
    const audit = createDecisionAudit();
    await audit.record(baseEntry({ tool: "fs_read", action: "read", resource: "README.md" }));
    const chunks: string[] = [];
    vi.spyOn(process.stdout, "write").mockImplementation((chunk: unknown) => {
      chunks.push(String(chunk));
      return true;
    });
    const code = await auditSubcommand.run(["list", "--json"]);
    expect(code).toBe(0);
    const parsed = chunks
      .join("")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(parsed.some((e) => e.kind === "permission_decision" && e.tool === "fs_read")).toBe(true);
  });

  it("fails closed on audit write failure for allow/ask but keeps deny", async () => {
    const failing = createDecisionAudit({
      writer: async () => {
        throw new Error("disk full");
      },
    });
    expect((await recordFailClosed(failing, baseEntry({ decision: "allow" }))).ok).toBe(false);
    expect((await recordFailClosed(failing, baseEntry({ decision: "ask" }))).ok).toBe(false);
    expect((await recordFailClosed(failing, baseEntry({ decision: "deny" }))).ok).toBe(false);
  });
});

describe("executor permission decision audit", () => {
  function stubTools(executed: string[]): Tool[] {
    return [
      {
        name: "fs_read",
        description: "read",
        inputSchema: { type: "object", properties: { path: { type: "string" } } },
        execute: async (input) => {
          executed.push(`read:${JSON.stringify(input)}`);
          return { content: "ok", isError: false };
        },
      },
      {
        name: "fs_write",
        description: "write",
        inputSchema: { type: "object", properties: { path: { type: "string" }, content: { type: "string" } } },
        execute: async (input) => {
          executed.push(`write:${JSON.stringify(input)}`);
          return { content: "written", isError: false };
        },
      },
    ];
  }

  it("records exactly one entry per execute with mode/sandbox/roots", async () => {
    const cwd = tempDir();
    const entries: Array<Record<string, unknown>> = [];
    const audit = createDecisionAudit({
      writer: async (e) => {
        entries.push(e);
      },
    });
    const executed: string[] = [];
    const executor = createToolExecutor({
      registry: createToolRegistry(stubTools(executed)),
      cwd,
      sessionId: "sess-audit",
      permission: createRuntimePermissionEngine({
        cwd,
        modules: structuredClone(PROFILE_PRESETS.developer),
      }),
      executionMode: "act",
      decisionAudit: audit,
      writableRoots: [cwd],
      sandboxPolicy: { mode: "off", networkAllowed: false },
    });

    const read = await executor.execute(
      { id: "c1", name: "fs_read", input: { path: "a.txt" } },
      new AbortController().signal,
    );
    expect(read.isError).toBe(false);
    const writeAsk = await executor.execute(
      { id: "c2", name: "fs_write", input: { path: "a.txt", content: "x" } },
      new AbortController().signal,
    );
    expect(writeAsk.isError).toBe(true);
    expect(writeAsk.content).toContain("Approval required");

    expect(entries).toHaveLength(2);
    expect(entries[0]).toMatchObject({
      kind: "permission_decision",
      sessionId: "sess-audit",
      callId: "c1",
      tool: "fs_read",
      decision: "allow",
      resolution: "policy",
      mode: "act",
      approvalMode: "ask",
      sandbox: { mode: "off", networkAllowed: false },
      writableRoots: [cwd],
    });
    expect(entries[1]).toMatchObject({
      callId: "c2",
      tool: "fs_write",
      decision: "ask",
      resolution: "policy",
    });
    expect(executed).toHaveLength(1);
  });

  it("fails closed when audit append fails for an allowed call", async () => {
    const cwd = tempDir();
    const executed: string[] = [];
    const executor = createToolExecutor({
      registry: createToolRegistry(stubTools(executed)),
      cwd,
      sessionId: "sess-audit",
      permission: createRuntimePermissionEngine({
        cwd,
        modules: structuredClone(PROFILE_PRESETS.developer),
      }),
      decisionAudit: createDecisionAudit({
        writer: async () => {
          throw new Error("audit sink down");
        },
      }),
    });
    const result = await executor.execute(
      { id: "c1", name: "fs_read", input: { path: "a.txt" } },
      new AbortController().signal,
    );
    expect(result.isError).toBe(true);
    expect(result.content).toContain("audit_unavailable");
    expect(executed).toHaveLength(0);
  });

  it("keeps deny when audit append fails (deny stays deny, never executes)", async () => {
    const cwd = tempDir();
    const executed: string[] = [];
    const executor = createToolExecutor({
      registry: createToolRegistry(stubTools(executed)),
      cwd,
      sessionId: "sess-audit",
      permission: createRuntimePermissionEngine({
        cwd,
        modules: structuredClone(PROFILE_PRESETS.developer),
      }),
      executionMode: "plan",
      decisionAudit: createDecisionAudit({
        writer: async () => {
          throw new Error("audit sink down");
        },
      }),
    });
    const result = await executor.execute(
      { id: "c1", name: "fs_write", input: { path: "a.txt", content: "x" } },
      new AbortController().signal,
    );
    expect(result.isError).toBe(true);
    expect(result.content).toContain("Permission denied");
    expect(result.content).toContain("PLAN");
    expect(result.content).not.toContain("audit_unavailable");
    expect(executed).toHaveLength(0);
  });
});
