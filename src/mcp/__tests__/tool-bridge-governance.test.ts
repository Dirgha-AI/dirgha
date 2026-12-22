/**
 * MCP bridge governance parity through the real tool executor.
 *
 * A real `McpServer` and `DefaultMcpClient` are wired over the in-process
 * loopback transport, bridged with `bridgeMcpTools`, registered in a
 * `ToolRegistry`, and executed through `createToolExecutor`. The assertions
 * prove that the executor's permission layer governs MCP-bridged tools exactly
 * like builtin tools:
 *   - read-only MCP tools are allowed;
 *   - write/exec-like and unknown MCP tools are denied under a deny policy;
 *   - approval-required MCP tools are refused without an approval and run
 *     with one;
 *   - every executed call produces exactly one canonical Guard decision-log
 *     record, a signed `guard.decision` receipt, and a permission-decision
 *     audit entry for both allow and deny;
 *   - absent engine defaults are preserved and a guardLog auto-wires the
 *     runtime engine;
 *   - read-only (plan) mode blocks mutating/unknown MCP tools;
 *   - guard log/signing failures fail closed;
 *   - the MCP bridge itself performs no permission check (its `_ctx` is
 *     ignored); the executor is the enforcement layer.
 *
 * Deterministic and offline: no network, no subprocess, no model.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { ToolCall } from "../../kernel/types.js";
import { DefaultMcpClient } from "../client.js";
import {
  McpServer,
  createLoopbackTransportPair,
  type McpServerTool,
} from "../server.js";
import { bridgeMcpTools } from "../tool-bridge.js";
import { createToolRegistry, type ToolRegistry } from "../../tools/registry.js";
import { createToolExecutor } from "../../tools/exec.js";
import { fsReadTool } from "../../tools/fs-read.js";
import { fsWriteTool } from "../../tools/fs-write.js";
import { createRuntimePermissionEngine } from "../../safety/lokahi-runtime.js";
import { PROFILE_PRESETS } from "../../safety/modules-config.js";
import {
  createDecisionAudit,
  type DecisionAudit,
  type DecisionAuditEntry,
} from "../../safety/decision-audit.js";
import {
  createGuardDecisionLog,
  verifyDecisionLogText,
  type GuardDecisionLog,
} from "../../safety/guard/decision-log.js";
import { RUNTIME_PERMISSION_MODULE } from "../../safety/guard/runtime-receipts.js";
import { GUARD_DECISION_RECEIPT_KIND } from "../../safety/guard/decision-receipt.js";
import {
  TrustStore,
  publicKeyRawBytes,
  toPrivateKeyObject,
  toPublicKeyObject,
} from "../../receipts/index.js";

const tempDirs: string[] = [];
const closers: Array<() => Promise<void>> = [];

function makeTempDir(prefix = "dirgha-mcp-governance-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (closers.length > 0) {
    await closers.pop()!();
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

const KEY_ID = "mcp-governance-test-2026";
const seed = Buffer.alloc(32, 0x5a);
const privateKey = toPrivateKeyObject(seed);
const publicKey = toPublicKeyObject(privateKey);
const signer = { keyId: KEY_ID, privateKey: seed };

function trustResolver(): ReturnType<TrustStore["resolver"]> {
  const store = new TrustStore();
  store.addKey(KEY_ID, publicKeyRawBytes(publicKey));
  return store.resolver();
}

const fixedNow = () => new Date("2026-01-02T03:04:05.000Z");
const signal = () => new AbortController().signal;

interface McpFixture {
  cwd: string;
  registry: ToolRegistry;
  calls: Map<string, number>;
  close: () => Promise<void>;
}

async function createMcpFixture(): Promise<McpFixture> {
  const cwd = makeTempDir();
  writeFileSync(join(cwd, "notes.txt"), "initial\n");
  const calls = new Map<string, number>();
  const tool = (name: string, reply: string): McpServerTool => ({
    name,
    description: `test MCP tool ${name}`,
    inputSchema: { type: "object" },
    handler: () => {
      calls.set(name, (calls.get(name) ?? 0) + 1);
      return { content: [{ type: "text", text: reply }] };
    },
  });
  const [serverSide, clientSide] = createLoopbackTransportPair();
  const server = new McpServer(serverSide, {
    onError: () => {
      /* keep test output clean */
    },
    tools: [
      tool("read_notes", "notes:initial"),
      tool("list_files", "notes.txt"),
      tool("write_file", "written"),
      tool("delete_file", "deleted"),
      tool("run_shell", "ran"),
      tool("diagnose", "diagnosed"),
    ],
  });
  const client = new DefaultMcpClient(clientSide, { requestTimeoutMs: 2_000 });
  await client.initialize();
  const bridged = await bridgeMcpTools(client, {
    serverName: "demo",
    prefix: "demo_",
  });
  const registry = createToolRegistry(bridged);
  const close = async () => {
    await client.close();
    await server.close();
  };
  closers.push(close);
  return { cwd, registry, calls, close };
}

interface AuditSink {
  audit: DecisionAudit;
  entries: DecisionReceiptEntry[];
}

type DecisionReceiptEntry = DecisionAuditEntry & Record<string, unknown>;

function createAuditSink(): AuditSink {
  const entries: DecisionReceiptEntry[] = [];
  const audit = createDecisionAudit({
    now: fixedNow,
    writer: async (entry) => {
      entries.push(entry as DecisionReceiptEntry);
    },
  });
  return { audit, entries };
}

function guardEntries(entries: readonly DecisionReceiptEntry[]): DecisionReceiptEntry[] {
  return entries.filter((entry) => entry.guard !== undefined);
}

function executorEntries(entries: readonly DecisionReceiptEntry[]): DecisionReceiptEntry[] {
  return entries.filter((entry) => entry.guard === undefined);
}

function createSignedLog(
  audit: DecisionAudit,
  opts: { failSigning?: boolean } = {},
): { log: GuardDecisionLog; lines: string[] } {
  const lines: string[] = [];
  let decisionSeq = 0;
  const log = createGuardDecisionLog({
    writer: async (line) => {
      lines.push(line);
    },
    audit,
    now: fixedNow,
    decisionId: () => `decision-${++decisionSeq}`,
    receipts: {
      signer: opts.failSigning
        ? { keyId: "broken", privateKey: Buffer.alloc(4) }
        : signer,
    },
  });
  return { log, lines };
}

function call(name: string, input: Record<string, unknown>, id = `call-${name}`): ToolCall {
  return { id, name, input };
}

describe("MCP-bridged tool governance through createToolExecutor", () => {
  it("allows read-only MCP tools and records one signed Guard receipt plus decision audit", async () => {
    const fx = await createMcpFixture();
    const sink = createAuditSink();
    const { log, lines } = createSignedLog(sink.audit);
    const permission = createRuntimePermissionEngine({
      cwd: fx.cwd,
      modules: PROFILE_PRESETS.developer,
      wasmLoader: null,
      guardLog: log,
    });
    const executor = createToolExecutor({
      registry: fx.registry,
      cwd: fx.cwd,
      env: {},
      sessionId: "session-read",
      permission,
      decisionAudit: sink.audit,
    });

    const result = await executor.execute(
      call("demo_read_notes", { path: "notes.txt" }, "read-1"),
      signal(),
    );

    expect(result.isError).toBe(false);
    expect(result.content).toContain("notes:initial");
    expect(fx.calls.get("read_notes")).toBe(1);

    const records = log.records();
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      module: RUNTIME_PERMISSION_MODULE,
      tool: "demo_read_notes",
      action: "read",
      resource: "notes.txt",
      effect: "allow",
      sessionId: "session-read",
      callId: "read-1",
    });
    expect(records[0]?.receipt?.kind).toBe(GUARD_DECISION_RECEIPT_KIND);
    expect(
      verifyDecisionLogText(lines.join(""), { keyResolver: trustResolver() }),
    ).toMatchObject({ valid: true, count: 1 });

    const guard = guardEntries(sink.entries);
    expect(guard).toHaveLength(1);
    expect(guard[0]).toMatchObject({
      kind: "permission_decision",
      tool: "demo_read_notes",
      action: "read",
      decision: "allow",
      ruleIds: ["runtime_permission_allow"],
    });
    expect(guard[0]?.guard?.seq).toBe(0);
    expect(guard[0]?.guard?.hash).toBe(records[0]?.hash);

    const exec = executorEntries(sink.entries);
    expect(exec).toHaveLength(1);
    expect(exec[0]).toMatchObject({
      kind: "permission_decision",
      tool: "demo_read_notes",
      decision: "allow",
      resolution: "policy",
    });
  });

  it("denies write/exec-like MCP tools under a deny policy and still receipts the deny", async () => {
    const fx = await createMcpFixture();
    const sink = createAuditSink();
    const { log, lines } = createSignedLog(sink.audit);
    const permission = createRuntimePermissionEngine({
      cwd: fx.cwd,
      modules: PROFILE_PRESETS.enterprise,
      guardLog: log,
      rules: [
        {
          id: "deny-mcp-mutations",
          action: "*",
          resource: "**",
          effect: "deny",
          reason: "MCP mutation denied by test policy",
          tools: ["demo_write_file", "demo_run_shell", "demo_delete_file", "demo_diagnose"],
        },
      ],
    });
    const executor = createToolExecutor({
      registry: fx.registry,
      cwd: fx.cwd,
      env: {},
      sessionId: "session-deny",
      permission,
      decisionAudit: sink.audit,
      autoApprove: true,
    });

    const read = await executor.execute(
      call("demo_read_notes", { path: "notes.txt" }, "read-allow"),
      signal(),
    );
    expect(read.isError).toBe(false);
    expect(fx.calls.get("read_notes")).toBe(1);

    for (const [name, input] of [
      ["demo_write_file", { path: "notes.txt", content: "changed" }],
      ["demo_run_shell", { command: "echo hello" }],
      ["demo_delete_file", { path: "notes.txt" }],
      ["demo_diagnose", { target: "notes.txt" }],
    ] as const) {
      const result = await executor.execute(call(name, input, `deny-${name}`), signal());
      expect(result.isError).toBe(true);
      expect(result.content).toContain("Permission denied");
      if (name === "demo_write_file") {
        // The write-like MCP tool is denied by the explicit deny rule.
        expect(result.content).toContain("MCP mutation denied by test policy");
      }
    }
    expect(fx.calls.get("write_file") ?? 0).toBe(0);
    expect(fx.calls.get("run_shell") ?? 0).toBe(0);
    expect(fx.calls.get("delete_file") ?? 0).toBe(0);
    expect(fx.calls.get("diagnose") ?? 0).toBe(0);

    const records = log.records();
    expect(records).toHaveLength(5);
    expect(records.map((r) => r.effect)).toEqual([
      "allow",
      "deny",
      "deny",
      "deny",
      "deny",
    ]);
    expect(records[0]).toMatchObject({
      tool: "demo_read_notes",
      action: "read",
    });
    expect(records[1]).toMatchObject({
      tool: "demo_write_file",
      action: "write",
      effect: "deny",
      ruleIds: ["runtime_permission_deny"],
    });
    expect(records[1]?.reason).toContain("MCP mutation denied by test policy");
    expect(records[2]).toMatchObject({
      tool: "demo_run_shell",
      action: "exec",
      effect: "deny",
    });
    expect(records[3]).toMatchObject({
      tool: "demo_delete_file",
      action: "delete",
      effect: "deny",
    });
    expect(records[4]).toMatchObject({
      tool: "demo_diagnose",
      action: "exec",
      effect: "deny",
    });
    for (const record of records) {
      expect(record.receipt?.kind).toBe(GUARD_DECISION_RECEIPT_KIND);
    }
    expect(
      verifyDecisionLogText(lines.join(""), { keyResolver: trustResolver() }),
    ).toMatchObject({ valid: true, count: 5 });

    const guard = guardEntries(sink.entries);
    expect(guard).toHaveLength(5);
    expect(guard.map((e) => e.decision)).toEqual([
      "allow",
      "deny",
      "deny",
      "deny",
      "deny",
    ]);
    const exec = executorEntries(sink.entries);
    expect(exec.map((e) => e.decision)).toEqual([
      "allow",
      "deny",
      "deny",
      "deny",
      "deny",
    ]);
    expect(exec[1]?.reason).toContain("MCP mutation denied by test policy");
  });

  it("refuses approval-required MCP calls without approval and runs them with one", async () => {
    const fx = await createMcpFixture();
    const sink = createAuditSink();
    const { log } = createSignedLog(sink.audit);
    const permission = createRuntimePermissionEngine({
      cwd: fx.cwd,
      modules: PROFILE_PRESETS.developer,
      wasmLoader: null,
      guardLog: log,
    });
    const executor = createToolExecutor({
      registry: fx.registry,
      cwd: fx.cwd,
      env: {},
      sessionId: "session-ask",
      permission,
      decisionAudit: sink.audit,
    });
    const writeCall = call(
      "demo_write_file",
      { path: "notes.txt", content: "changed" },
      "write-1",
    );

    const refused = await executor.execute(writeCall, signal());
    expect(refused.isError).toBe(true);
    expect(refused.content).toContain("Approval required");
    expect(fx.calls.get("write_file") ?? 0).toBe(0);

    const approved = await executor.execute(writeCall, signal(), {
      permissionApproved: true,
    });
    expect(approved.isError).toBe(false);
    expect(approved.content).toContain("written");
    expect(fx.calls.get("write_file")).toBe(1);

    const records = log.records();
    expect(records).toHaveLength(2);
    expect(records.map((r) => r.effect)).toEqual(["ask", "ask"]);
    expect(records.map((r) => r.tool)).toEqual([
      "demo_write_file",
      "demo_write_file",
    ]);
    expect(records.every((r) => r.action === "write")).toBe(true);
    expect(records.every((r) => r.receipt?.kind === GUARD_DECISION_RECEIPT_KIND)).toBe(true);

    const exec = executorEntries(sink.entries);
    expect(exec).toHaveLength(2);
    expect(exec[0]).toMatchObject({
      tool: "demo_write_file",
      decision: "ask",
      resolution: "policy",
    });
    expect(exec[1]).toMatchObject({
      tool: "demo_write_file",
      decision: "allow",
      resolution: "prompt",
    });
  });

  it("preserves absent-engine defaults and auto-wires the runtime engine when guardLog is supplied", async () => {
    const fx = await createMcpFixture();
    const writeCall = call(
      "demo_write_file",
      { path: "notes.txt", content: "changed" },
      "absent-write",
    );

    // Absent permission engine: documented permissive default, no guardLog.
    const absentExecutor = createToolExecutor({
      registry: fx.registry,
      cwd: fx.cwd,
      env: {},
      sessionId: "session-absent",
      decisionAudit: createAuditSink().audit,
    });
    expect(absentExecutor.checkPermission?.(writeCall)).toEqual({
      allowed: true,
      reason: "no permission engine configured",
      requiresApproval: false,
    });
    const absentResult = await absentExecutor.execute(writeCall, signal());
    expect(absentResult.isError).toBe(false);
    expect(fx.calls.get("write_file")).toBe(1);

    // Present engine: write inside cwd requires approval, so no approval
    // means the executor refuses before the MCP handler runs.
    const sink = createAuditSink();
    const presentEngine = createRuntimePermissionEngine({
      cwd: fx.cwd,
      modules: PROFILE_PRESETS.developer,
      wasmLoader: null,
    });
    const presentExecutor = createToolExecutor({
      registry: fx.registry,
      cwd: fx.cwd,
      env: {},
      sessionId: "session-present",
      permission: presentEngine,
      decisionAudit: sink.audit,
    });
    expect(presentExecutor.checkPermission?.(writeCall)).toMatchObject({
      allowed: true,
      requiresApproval: true,
    });
    const presentResult = await presentExecutor.execute(writeCall, signal());
    expect(presentResult.isError).toBe(true);
    expect(presentResult.content).toContain("Approval required");
    expect(fx.calls.get("write_file")).toBe(1);

    // A guardLog alone is enough to auto-wire the runtime engine, so MCP reads
    // are receipted even when the caller did not pass `permission`.
    const autoSink = createAuditSink();
    const { log } = createSignedLog(autoSink.audit);
    const autoExecutor = createToolExecutor({
      registry: fx.registry,
      cwd: fx.cwd,
      env: {},
      sessionId: "session-auto",
      guardLog: log,
      decisionAudit: autoSink.audit,
    });
    const autoResult = await autoExecutor.execute(
      call("demo_list_files", { path: "." }, "auto-read"),
      signal(),
    );
    expect(autoResult.isError).toBe(false);
    expect(autoResult.content).toContain("notes.txt");
    expect(log.records()).toHaveLength(1);
    expect(log.records()[0]).toMatchObject({
      module: RUNTIME_PERMISSION_MODULE,
      tool: "demo_list_files",
      action: "read",
      effect: "allow",
    });
  });

  it("blocks write/exec-like and unknown MCP tools in plan mode, even with autoApprove", async () => {
    const fx = await createMcpFixture();
    const sink = createAuditSink();
    const { log } = createSignedLog(sink.audit);
    const permission = createRuntimePermissionEngine({
      cwd: fx.cwd,
      modules: PROFILE_PRESETS.developer,
      wasmLoader: null,
      executionMode: "plan",
      guardLog: log,
    });
    const executor = createToolExecutor({
      registry: fx.registry,
      cwd: fx.cwd,
      env: {},
      sessionId: "session-plan",
      permission,
      executionMode: "plan",
      guardLog: log,
      autoApprove: true,
      decisionAudit: sink.audit,
    });

    const read = await executor.execute(
      call("demo_read_notes", { path: "notes.txt" }, "plan-read"),
      signal(),
    );
    expect(read.isError).toBe(false);
    expect(fx.calls.get("read_notes")).toBe(1);

    for (const name of ["demo_write_file", "demo_run_shell", "demo_diagnose"]) {
      const result = await executor.execute(
        call(name, { path: "notes.txt", command: "echo hi" }, `plan-${name}`),
        signal(),
      );
      expect(result.isError).toBe(true);
      expect(result.content).toContain("Permission denied");
      expect(result.content).toContain("plan_mode:");
    }
    expect(fx.calls.get("write_file") ?? 0).toBe(0);
    expect(fx.calls.get("run_shell") ?? 0).toBe(0);
    expect(fx.calls.get("diagnose") ?? 0).toBe(0);

    const records = log.records();
    expect(records).toHaveLength(4);
    expect(records[0]).toMatchObject({
      tool: "demo_read_notes",
      effect: "allow",
      action: "read",
    });
    for (const record of records.slice(1)) {
      expect(record.effect).toBe("deny");
      expect(record.ruleIds).toContain("mode-plan");
    }
    expect(records[1]).toMatchObject({
      tool: "demo_write_file",
      action: "write",
    });
    expect(records[2]).toMatchObject({
      tool: "demo_run_shell",
      action: "exec",
    });
    expect(records[3]).toMatchObject({
      tool: "demo_diagnose",
      action: "exec",
    });
  });

  it("receipts plan-mode denials through an explicit engine's guardLog when the executor has none", async () => {
    const fx = await createMcpFixture();
    const sink = createAuditSink();
    const { log, lines } = createSignedLog(sink.audit);
    const permission = createRuntimePermissionEngine({
      cwd: fx.cwd,
      modules: PROFILE_PRESETS.developer,
      wasmLoader: null,
      executionMode: "plan",
      guardLog: log,
    });
    const executor = createToolExecutor({
      registry: fx.registry,
      cwd: fx.cwd,
      env: {},
      sessionId: "session-plan-engine-only",
      permission,
      executionMode: "plan",
      decisionAudit: sink.audit,
    });

    const result = await executor.execute(
      call(
        "demo_write_file",
        { path: "notes.txt", content: "changed" },
        "plan-engine-only-write",
      ),
      signal(),
    );
    expect(result.isError).toBe(true);
    expect(result.content).toContain("Permission denied");
    expect(result.content).toContain("plan_mode:");
    expect(fx.calls.get("write_file") ?? 0).toBe(0);

    const records = log.records();
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      module: RUNTIME_PERMISSION_MODULE,
      tool: "demo_write_file",
      action: "write",
      effect: "deny",
      callId: "plan-engine-only-write",
      sessionId: "session-plan-engine-only",
    });
    expect(records[0]?.ruleIds).toContain("mode-plan");
    expect(records[0]?.receipt?.kind).toBe(GUARD_DECISION_RECEIPT_KIND);
    expect(
      verifyDecisionLogText(lines.join(""), { keyResolver: trustResolver() }),
    ).toMatchObject({ valid: true, count: 1 });

    const guard = guardEntries(sink.entries);
    expect(guard).toHaveLength(1);
    expect(guard[0]).toMatchObject({
      kind: "permission_decision",
      tool: "demo_write_file",
      decision: "deny",
      resolution: "plan_mode",
    });
    expect(guard[0]?.guard?.seq).toBe(0);
  });

  it("governs builtin and MCP-bridged tools identically under the same policy", async () => {
    const fx = await createMcpFixture();
    writeFileSync(join(fx.cwd, "notes.txt"), "initial\n");
    const registry = createToolRegistry([
      ...fx.registry.list(),
      fsReadTool,
      fsWriteTool,
    ]);
    const sink = createAuditSink();
    const { log, lines } = createSignedLog(sink.audit);
    const permission = createRuntimePermissionEngine({
      cwd: fx.cwd,
      modules: PROFILE_PRESETS.enterprise,
      guardLog: log,
      rules: [
        {
          id: "deny-parity-writes",
          action: "*",
          resource: "**",
          effect: "deny",
          reason: "write tools denied by parity policy",
          tools: ["fs_write", "demo_write_file"],
        },
      ],
    });
    const executor = createToolExecutor({
      registry,
      cwd: fx.cwd,
      env: {},
      sessionId: "session-parity",
      permission,
      decisionAudit: sink.audit,
      autoApprove: true,
    });

    const builtinRead = await executor.execute(
      call("fs_read", { path: "notes.txt" }, "builtin-read"),
      signal(),
    );
    const mcpRead = await executor.execute(
      call("demo_read_notes", { path: "notes.txt" }, "mcp-read"),
      signal(),
    );
    expect(builtinRead.isError).toBe(false);
    expect(mcpRead.isError).toBe(false);
    expect(fx.calls.get("read_notes")).toBe(1);

    const builtinWrite = await executor.execute(
      call("fs_write", { path: "notes.txt", content: "changed" }, "builtin-write"),
      signal(),
    );
    const mcpWrite = await executor.execute(
      call(
        "demo_write_file",
        { path: "notes.txt", content: "changed" },
        "mcp-write",
      ),
      signal(),
    );
    expect(builtinWrite.isError).toBe(true);
    expect(mcpWrite.isError).toBe(true);
    expect(builtinWrite.content).toContain("write tools denied by parity policy");
    expect(mcpWrite.content).toContain("write tools denied by parity policy");
    expect(fx.calls.get("write_file") ?? 0).toBe(0);

    const records = log.records();
    expect(records).toHaveLength(4);
    expect(records.map((r) => r.effect)).toEqual(["allow", "allow", "deny", "deny"]);
    expect(records.map((r) => r.tool)).toEqual([
      "fs_read",
      "demo_read_notes",
      "fs_write",
      "demo_write_file",
    ]);
    expect(records.map((r) => r.module)).toEqual([
      RUNTIME_PERMISSION_MODULE,
      RUNTIME_PERMISSION_MODULE,
      RUNTIME_PERMISSION_MODULE,
      RUNTIME_PERMISSION_MODULE,
    ]);
    for (const record of records) {
      expect(record.receipt?.kind).toBe(GUARD_DECISION_RECEIPT_KIND);
    }
    expect(records[2]).toMatchObject({ action: "write", effect: "deny" });
    expect(records[3]).toMatchObject({ action: "write", effect: "deny" });
    expect(
      verifyDecisionLogText(lines.join(""), { keyResolver: trustResolver() }),
    ).toMatchObject({ valid: true, count: 4 });

    const guard = guardEntries(sink.entries);
    expect(guard).toHaveLength(4);
    expect(guard.map((e) => e.decision)).toEqual(["allow", "allow", "deny", "deny"]);
    const exec = executorEntries(sink.entries);
    expect(exec).toHaveLength(4);
    expect(exec.map((e) => e.decision)).toEqual(["allow", "allow", "deny", "deny"]);
  });

  it("fails closed when the Guard decision log or receipt signing fails", async () => {
    const fx = await createMcpFixture();

    // Writer failure.
    const sink = createAuditSink();
    const failingLog = createGuardDecisionLog({
      writer: async () => {
        throw new Error("disk full");
      },
      audit: sink.audit,
      now: fixedNow,
      receipts: { signer },
    });
    const writerEngine = createRuntimePermissionEngine({
      cwd: fx.cwd,
      modules: PROFILE_PRESETS.developer,
      wasmLoader: null,
      guardLog: failingLog,
    });
    const writerExecutor = createToolExecutor({
      registry: fx.registry,
      cwd: fx.cwd,
      env: {},
      sessionId: "session-log-fail",
      permission: writerEngine,
      decisionAudit: sink.audit,
    });
    const writerResult = await writerExecutor.execute(
      call("demo_read_notes", { path: "notes.txt" }, "log-fail"),
      signal(),
    );
    expect(writerResult.isError).toBe(true);
    expect(writerResult.content).toContain("Permission denied");
    expect(writerResult.content).toContain("audit_unavailable");
    expect(writerResult.content).toContain("disk full");
    expect(fx.calls.get("read_notes") ?? 0).toBe(0);
    const writerExec = executorEntries(sink.entries);
    expect(writerExec).toHaveLength(1);
    expect(writerExec[0]).toMatchObject({
      tool: "demo_read_notes",
      decision: "deny",
      resolution: "hard_deny",
    });
    expect(writerExec[0]?.ruleIds).toEqual(["guard.audit_unavailable"]);

    // Signing failure.
    const signSink = createAuditSink();
    const signLog = createSignedLog(signSink.audit, { failSigning: true }).log;
    const signEngine = createRuntimePermissionEngine({
      cwd: fx.cwd,
      modules: PROFILE_PRESETS.developer,
      wasmLoader: null,
      guardLog: signLog,
    });
    const signExecutor = createToolExecutor({
      registry: fx.registry,
      cwd: fx.cwd,
      env: {},
      sessionId: "session-sign-fail",
      permission: signEngine,
      decisionAudit: signSink.audit,
    });
    const signResult = await signExecutor.execute(
      call("demo_list_files", { path: "." }, "sign-fail"),
      signal(),
    );
    expect(signResult.isError).toBe(true);
    expect(signResult.content).toContain("Permission denied");
    expect(signResult.content).toContain("audit_unavailable");
    expect(fx.calls.get("list_files") ?? 0).toBe(0);
  });

  it("does not enforce permissions inside the MCP bridge itself; _ctx is ignored", async () => {
    const fx = await createMcpFixture();
    const bridged = fx.registry.get("demo_write_file");
    expect(bridged).toBeDefined();

    // Unlike the executor, the bridge executes without consulting any
    // permission engine and without reading `_ctx`.
    const fakeCtx = {
      cwd: fx.cwd,
      env: {},
      sessionId: "direct-bridge",
      signal: signal(),
      sandbox: null,
      sandboxMode: "off" as const,
    };
    const direct = await bridged!.execute(
      { path: "notes.txt", content: "changed" },
      fakeCtx,
    );
    expect(direct.isError).toBe(false);
    expect(direct.content).toBe("written");
    expect(fx.calls.get("write_file")).toBe(1);

    // The same call through the executor is governed: a plan-mode executor
    // refuses it, and the MCP handler count does not change.
    const sink = createAuditSink();
    const { log } = createSignedLog(sink.audit);
    const executor = createToolExecutor({
      registry: fx.registry,
      cwd: fx.cwd,
      env: {},
      sessionId: "session-enforced",
      executionMode: "plan",
      guardLog: log,
      decisionAudit: sink.audit,
    });
    const governed = await executor.execute(
      call("demo_write_file", { path: "notes.txt", content: "changed" }, "governed"),
      signal(),
    );
    expect(governed.isError).toBe(true);
    expect(governed.content).toContain("Permission denied");
    expect(governed.content).toContain("plan_mode:");
    expect(fx.calls.get("write_file")).toBe(1);
    expect(log.records()).toHaveLength(1);
    expect(log.records()[0]).toMatchObject({
      tool: "demo_write_file",
      effect: "deny",
    });
  });
});
