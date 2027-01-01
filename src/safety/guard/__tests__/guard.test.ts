/**
 * Dirgha Guard tests: deny-wins matrix, explain golden vectors, decision-log
 * hash chain + masking + tamper rejection, and module adapter round-trips.
 */

import { afterEach, describe, expect, it } from "vitest";
import {
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  BUILTIN_PERMISSION_RULES,
  evaluatePermissionRules,
} from "../../permission-rules.js";
import type { DecisionAuditEntry } from "../../decision-audit.js";
import {
  createGuard,
  createGuardAdapter,
  createGuardDecisionLog,
  createMcpGuardAdapter,
  createSavvyGuardAdapter,
  createToolCallGuardAdapter,
  computeDecisionLogRecordHash,
  GENESIS_HASH,
  GUARD_DECISION_LOG_SCHEMA,
  GUARD_DECISION_SCHEMA,
  GUARD_EXPLAIN_SCHEMA,
  GUARD_FROZEN_RULE_IDS,
  maskGuardString,
  maskGuardValue,
  parseDecisionLogText,
  verifyDecisionLogFile,
  verifyDecisionLogRecords,
  verifyDecisionLogText,
  verifyGuardTrace,
  type GuardCall,
  type GuardDecisionLogRecord,
} from "../index.js";

const tempDirs: string[] = [];

function makeTempDir(prefix = "dirgha-guard-test-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

function makeGuard(rules: unknown[] = [], policyVersion = "test.v1") {
  const cwd = makeTempDir("dirgha-guard-cwd-");
  const home = makeTempDir("dirgha-guard-home-");
  return {
    cwd,
    home,
    guard: createGuard({
      cwd,
      homeDir: home,
      rules,
      policyVersion,
    }),
  };
}

describe("Guard deny-wins matrix", () => {
  it("freezes every built-in rule id and synthetic fail-closed id", () => {
    const builtinIds = BUILTIN_PERMISSION_RULES.map((r) => r.id);
    for (const id of builtinIds) {
      expect(GUARD_FROZEN_RULE_IDS).toContain(id);
    }
    for (const id of [
      "invalid_permission_rule",
      "guard.default_deny",
      "guard.invalid_call",
      "guard.evaluation_error",
      "guard.audit_unavailable",
      "runtime_permission_allow",
      "runtime_permission_ask",
      "runtime_permission_deny",
    ]) {
      expect(GUARD_FROZEN_RULE_IDS).toContain(id);
    }
  });

  it("deny beats ask and allow regardless of rule order or source", () => {
    const rules = [
      { id: "user-allow-exec", action: "exec", resource: "**", effect: "allow", reason: "allow exec" },
      { id: "user-ask-exec", action: "exec", resource: "**", effect: "ask", reason: "ask exec" },
      { id: "project-deny-exec", action: "exec", resource: "**", effect: "deny", reason: "deny exec" },
    ];
    const { guard, cwd } = makeGuard(rules);
    const call: GuardCall = { tool: "shell", action: "exec", target: "echo hi" };
    const decision = guard.check(call, { explain: "full" });
    expect(decision.schemaVersion).toBe(GUARD_DECISION_SCHEMA);
    expect(decision.effect).toBe("deny");
    expect(decision.allowed).toBe(false);
    expect(decision.requiresApproval).toBe(false);
    expect(decision.ruleIds).toEqual(["project-deny-exec"]);
    expect(decision.trace.decisiveRuleId).toBe("project-deny-exec");

    // Same rule set reversed: effect and winning rule ids are unchanged.
    const reversed = makeGuard([...rules].reverse());
    const reversedDecision = reversed.guard.check(call);
    expect(reversedDecision.effect).toBe("deny");
    expect(reversedDecision.ruleIds).toEqual(["project-deny-exec"]);

    // The underlying rule engine agrees on the matrix.
    const loaded = guard.loadedRules;
    const engineDecision = evaluatePermissionRules(
      loaded.rules,
      { tool: "shell", action: "exec", target: "echo hi" },
      { cwd },
    );
    expect(engineDecision.effect).toBe("deny");
  });

  it("ask beats allow when no deny matches", () => {
    const { guard } = makeGuard([
      { id: "user-allow-read", action: "read", resource: "../**", effect: "allow", reason: "allow outside read" },
    ]);
    const decision = guard.check({ tool: "fs_read", action: "read", target: "../notes.txt" });
    expect(decision.effect).toBe("ask");
    expect(decision.allowed).toBe(true);
    expect(decision.requiresApproval).toBe(true);
    expect(decision.ruleIds).toEqual(["read-outside-cwd"]);
  });

  it("built-in audit-key deny and outside-cwd write deny cannot be weakened", () => {
    const { guard } = makeGuard([
      { id: "user-allow-keys", action: "read", resource: "**", effect: "allow", reason: "allow all reads" },
      { id: "user-allow-writes", action: "write", resource: "**", effect: "allow", reason: "allow all writes" },
    ]);
    const keyDecision = guard.check({
      tool: "fs_read",
      action: "read",
      target: "data/keys/lokahi_ed25519.key",
    });
    expect(keyDecision.effect).toBe("deny");
    expect(keyDecision.ruleIds).toEqual(["audit-credential-protected"]);

    const escapeDecision = guard.check({
      tool: "fs_write",
      action: "write",
      target: "../escape.txt",
    });
    expect(escapeDecision.effect).toBe("deny");
    expect(escapeDecision.ruleIds).toEqual(["write-outside-cwd"]);
  });

  it("fails closed on invalid rules, malformed calls and default-deny", () => {
    const { guard } = makeGuard([
      { id: "bad-rule", action: "exec", resource: "/[unclosed", effect: "allow", reason: "broken" },
    ]);
    const invalid = guard.check({ tool: "fs_read", action: "read", target: "src/index.ts" });
    expect(invalid.effect).toBe("deny");
    expect(invalid.ruleIds).toEqual(["invalid_permission_rule"]);
    expect(invalid.reason).toContain("invalid_permission_rule");
    expect(verifyGuardTrace(invalid.trace).valid).toBe(true);

    const clean = makeGuard();
    const malformed = clean.guard.check({ tool: "", action: "bogus", target: "" });
    expect(malformed.effect).toBe("deny");
    expect(malformed.ruleIds).toEqual(["guard.invalid_call"]);
    expect(verifyGuardTrace(malformed.trace).valid).toBe(true);

    const defaultDeny = clean.guard.check({
      tool: "spend_tool",
      action: "spend",
      target: "10",
    });
    expect(defaultDeny.effect).toBe("deny");
    expect(defaultDeny.ruleIds).toEqual(["guard.default_deny"]);
    expect(defaultDeny.reason).toContain("default-deny");
  });

  it("fails closed when a malformed user rules file is present", () => {
    const cwd = makeTempDir("dirgha-guard-cwd-");
    const home = makeTempDir("dirgha-guard-home-");
    const userFile = join(home, "permissions.json");
    writeFileSync(userFile, "{ not json", "utf8");
    const guard = createGuard({ cwd, homeDir: home, userFile, policyVersion: "test.v1" });
    const decision = guard.check({ tool: "fs_read", action: "read", target: "src/a.ts" });
    expect(decision.effect).toBe("deny");
    expect(decision.ruleIds).toEqual(["invalid_permission_rule"]);
  });
});

describe("Guard explain golden vectors", () => {
  it("produces deterministic JSON and hashes across levels", () => {
    const { guard } = makeGuard([], "golden.v1");
    const call: GuardCall = {
      tool: "shell",
      action: "exec",
      target: "rm -rf build",
      inputs: {
        command: "rm -rf build",
        token: "ghp_abcdefghijklmnop",
        contact: "alice@example.com",
      },
    };
    const fails = guard.check(call, { explain: "fails" });
    const failsAgain = guard.check(call, { explain: "fails" });
    expect(JSON.stringify(fails)).toBe(JSON.stringify(failsAgain));
    expect(fails.effect).toBe("ask");
    expect(fails.ruleIds).toEqual(["exec-danger-force", "exec-default"]);
    expect(fails.trace.schemaVersion).toBe(GUARD_EXPLAIN_SCHEMA);
    expect(fails.trace.level).toBe("fails");
    expect(fails.trace.decisiveRuleId).toBe("exec-danger-force");
    expect(fails.trace.masking.applied).toBe(true);
    expect(fails.trace.inputs.input).toEqual({
      command: "rm -rf build",
      contact: "[EMAIL]",
      token: "[MASKED]",
    });
    expect(fails.trace.steps.length).toBe(2);
    for (const step of fails.trace.steps) {
      expect(step).not.toHaveProperty("reason");
      expect(step).not.toHaveProperty("inputs");
    }
    expect(verifyGuardTrace(fails.trace)).toEqual({ valid: true });

    const notes = guard.explain(call, "notes");
    expect(notes.trace.steps.length).toBe(BUILTIN_PERMISSION_RULES.length);
    for (const step of notes.trace.steps) {
      expect(step).not.toHaveProperty("index");
      expect(step).not.toHaveProperty("resource");
    }

    const full = guard.explain(call, "full");
    expect(full.trace.steps.length).toBe(BUILTIN_PERMISSION_RULES.length);
    const decisiveStep = full.trace.steps.find((s) => s.ruleId === "exec-danger-force");
    expect(decisiveStep?.matched).toBe(true);
    expect(decisiveStep?.reason).toContain("destructive");
    expect(decisiveStep?.inputs).toEqual(fails.trace.inputs);
    expect(decisiveStep?.observed).toEqual({
      tool: "shell",
      action: "exec",
      target: "rm -rf build",
    });

    // Different levels are distinct hashed documents.
    expect(new Set([fails.trace.traceId, notes.trace.traceId, full.trace.traceId]).size).toBe(3);

    // Golden vector: pinned hashes for golden.v1 + this call at fails level.
    expect({
      schemaVersion: fails.trace.schemaVersion,
      decisiveRuleId: fails.trace.decisiveRuleId,
      ruleIds: fails.trace.ruleIds,
      inputs: fails.trace.inputs,
      inputsDigest: fails.trace.inputsDigest,
      masking: fails.trace.masking,
      steps: fails.trace.steps,
      traceHash: fails.trace.traceHash,
      traceId: fails.trace.traceId,
    }).toEqual(GOLDEN_EXPLAIN_VECTOR);
  });

  it("rejects tampered explain traces", () => {
    const { guard } = makeGuard([], "golden.v1");
    const decision = guard.check(
      { tool: "fs_read", action: "read", target: "data/keys/lokahi_ed25519.key" },
      { explain: "fails" },
    );
    expect(decision.effect).toBe("deny");
    expect(decision.trace.decisiveRuleId).toBe("audit-credential-protected");
    expect(verifyGuardTrace(decision.trace)).toEqual({ valid: true });

    const badHash = { ...decision.trace, traceHash: "0".repeat(64) };
    expect(verifyGuardTrace(badHash).valid).toBe(false);
    expect(verifyGuardTrace(badHash).reason).toBe("trace_hash_mismatch");

    const badInputs = {
      ...decision.trace,
      inputs: { ...decision.trace.inputs, target: "src/safe.ts" },
    };
    expect(verifyGuardTrace(badInputs).reason).toBe("inputs_digest_mismatch");

    const badId = { ...decision.trace, traceId: "sha256:" + "f".repeat(64) };
    expect(verifyGuardTrace(badId).reason).toBe("trace_id_mismatch");
  });
});

describe("Guard masking", () => {
  it("masks keys and PII/secret values recursively without mutating input", () => {
    const cyclic: Record<string, unknown> = {
      apiKey: "plain-secret",
      email: "alice@example.com",
      card: "4111 1111 1111 1111",
      phone: "+91 98765 43210",
      pan: "ABCDE1234F",
      aadhaar: "1234 5678 9012",
      otp: 123456,
      note: "Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcdefghijklmnop",
      nested: { password: "hunter2", firstName: "Alice" },
    };
    cyclic.self = cyclic;
    const snapshot = JSON.stringify(cyclic, (k, v) => (k === "self" ? "[self]" : v));
    const masked = maskGuardValue(cyclic, { maskKeys: ["first_name"] });
    expect(JSON.stringify(cyclic, (k, v) => (k === "self" ? "[self]" : v))).toBe(snapshot);
    const out = masked.value as Record<string, unknown>;
    expect(out.apiKey).toBe("[MASKED]");
    expect(out.email).toBe("[EMAIL]");
    expect(out.card).toBe("[CARD]");
    expect(out.phone).toBe("[PHONE]");
    expect(out.pan).toBe("[PAN]");
    expect(out.aadhaar).toBe("[AADHAAR]");
    expect(out.otp).toBe("[OTP]");
    expect(out.note).toBe("Authorization: Bearer [MASKED]");
    expect(out.nested).toEqual({ firstName: "[MASKED]", password: "[MASKED]" });
    expect(out.self).toBe("[CIRCULAR]");
    expect(masked.applied).toBe(true);
    expect(masked.redactions).toBeGreaterThanOrEqual(9);
    const serialized = JSON.stringify(masked.value);
    for (const raw of [
      "plain-secret",
      "alice@example.com",
      "4111 1111 1111 1111",
      "98765",
      "ABCDE1234F",
      "1234 5678 9012",
      "hunter2",
      "Alice",
    ]) {
      expect(serialized).not.toContain(raw);
    }
  });

  it("is idempotent on already-masked strings", () => {
    const first = maskGuardString(
      "contact bob@example.com api_key=sk-canary-1234567890 card 4111111111111111",
    );
    expect(first.redactions).toBeGreaterThanOrEqual(3);
    const second = maskGuardString(first.value);
    expect(second.value).toBe(first.value);
    expect(second.redactions).toBe(0);
    expect(maskGuardString("sk-canary-1234567890").value).toBe("[SECRET]");
    expect(maskGuardString("ghp_abcdefghijklmnop").value).toBe("[SECRET]");
    expect(maskGuardString("card 4111111111111111").value).toBe("card [CARD]");
    expect(maskGuardString("card 4111111111111112").value).toBe("card 4111111111111112");
    expect(maskGuardString("date 2026-12-19").value).toBe("date 2026-12-19");
  });
});

describe("Guard decision log", () => {
  function fixedClock() {
    let tick = 0;
    let id = 0;
    return {
      now: () => new Date(Date.UTC(2026, 11, 19, 0, 0, tick++)),
      decisionId: () => `dec-${id++}`,
    };
  }

  it("appends a hash-chained log, masks secrets, and forwards to decision-audit", async () => {
    const dir = makeTempDir("dirgha-guard-log-");
    const logPath = join(dir, "guard-decisions.jsonl");
    const { cwd, home } = makeGuard();
    const auditEntries: DecisionAuditEntry[] = [];
    const clock = fixedClock();
    const log = createGuardDecisionLog({
      path: logPath,
      now: clock.now,
      decisionId: clock.decisionId,
      auditWriter: async (entry) => {
        auditEntries.push(entry as unknown as DecisionAuditEntry);
      },
    });
    const guard = createGuard({ cwd, homeDir: home, policyVersion: "log.v1" });

    const call1: GuardCall = {
      tool: "fs_read",
      action: "read",
      target: "src/index.ts",
      actor: "alice@example.com",
      inputs: {
        path: "src/index.ts",
        contact: "bob@example.com",
        api_key: "sk-canary-1234567890",
        card: "4111 1111 1111 1111",
      },
    };
    const decision1 = guard.check(call1);
    expect(decision1.effect).toBe("allow");
    const record1 = await log.append({
      decision: decision1,
      call: call1,
      module: "dirgha-cli",
      sessionId: "s1",
      latencyMs: 3,
    });
    expect(record1.schema).toBe(GUARD_DECISION_LOG_SCHEMA);
    expect(record1.v).toBe(1);
    expect(record1.seq).toBe(0);
    expect(record1.prevHash).toBe(GENESIS_HASH);
    expect(record1.hash).toMatch(/^[0-9a-f]{64}$/);
    expect(record1.decisionId).toBe("dec-0");
    expect(record1.policyVersion).toBe("log.v1");
    expect(record1.masking.applied).toBe(true);
    expect(record1.masking.redactions).toBeGreaterThanOrEqual(3);
    expect(record1.actor).toBe("[EMAIL]");
    expect(record1.resource).toBe("src/index.ts");
    expect(record1.inputs).toEqual({
      tool: "fs_read",
      action: "read",
      target: "src/index.ts",
      actor: "[EMAIL]",
      input: {
        path: "src/index.ts",
        contact: "[EMAIL]",
        api_key: "[MASKED]",
        card: "[CARD]",
      },
    });
    expect(record1.traceId).toBe(decision1.trace.traceId);
    expect(record1.traceHash).toBe(decision1.trace.traceHash);
    expect(computeDecisionLogRecordHash(record1)).toBe(record1.hash);

    const call2: GuardCall = {
      tool: "fs_write",
      action: "write",
      target: "../escape.txt",
    };
    const decision2 = guard.check(call2);
    expect(decision2.effect).toBe("deny");
    const record2 = await log.append({
      decision: decision2,
      call: call2,
      module: "dirgha-cli",
    });
    expect(record2.seq).toBe(1);
    expect(record2.prevHash).toBe(record1.hash);
    expect(record2.decisionId).toBe("dec-1");
    expect(record2.effect).toBe("deny");
    expect(record2.ruleIds).toEqual(["write-outside-cwd"]);

    // File contents never contain raw PII/secrets.
    const rawFile = readFileSync(logPath, "utf8");
    expect(rawFile).not.toContain("alice@example.com");
    expect(rawFile).not.toContain("bob@example.com");
    expect(rawFile).not.toContain("sk-canary-1234567890");
    expect(rawFile).not.toContain("sk-canary-1234567890");
    expect(rawFile).not.toContain("4111 1111 1111 1111");

    const parsed = parseDecisionLogText(rawFile);
    expect(parsed.error).toBeUndefined();
    expect(parsed.records).toHaveLength(2);
    expect(parsed.records[0]).toEqual(record1);
    expect(verifyDecisionLogFile(logPath)).toMatchObject({
      valid: true,
      count: 2,
      head: record2.hash,
    });
    expect(await log.verify()).toMatchObject({ valid: true, count: 2, head: record2.hash });

    // Existing decision-audit writer received one linked entry per decision.
    expect(auditEntries).toHaveLength(2);
    expect(auditEntries[0]).toMatchObject({
      kind: "permission_decision",
      tool: "fs_read",
      action: "read",
      resource: "src/index.ts",
      decision: "allow",
      resolution: "policy",
      ruleIds: ["read-inside-cwd"],
      guard: {
        schema: GUARD_DECISION_LOG_SCHEMA,
        seq: 0,
        hash: record1.hash,
        prevHash: GENESIS_HASH,
        traceId: record1.traceId,
        traceHash: record1.traceHash,
        masking: record1.masking,
      },
    });
    expect(auditEntries[1]).toMatchObject({
      kind: "permission_decision",
      decision: "deny",
      resolution: "hard_deny",
      ruleIds: ["write-outside-cwd"],
      guard: { seq: 1, hash: record2.hash, prevHash: record1.hash },
    });
    expect(JSON.stringify(auditEntries)).not.toContain("bob@example.com");

    // Resume from the existing chain and keep extending it.
    const resumed = createGuardDecisionLog({
      path: logPath,
      now: () => new Date("2026-12-19T01:00:00.000Z"),
      decisionId: () => "dec-resumed",
      auditWriter: async () => {},
    });
    const decision3 = guard.check({ tool: "fs_read", action: "read", target: "README.md" });
    const record3 = await resumed.append({
      decision: decision3,
      call: { tool: "fs_read", action: "read", target: "README.md" },
      module: "dirgha-cli",
    });
    expect(record3.seq).toBe(2);
    expect(record3.prevHash).toBe(record2.hash);
    expect(verifyDecisionLogFile(logPath)).toMatchObject({
      valid: true,
      count: 3,
      head: record3.hash,
    });
  });

  it("rejects tampering: edited field, deleted line, reordered lines, bad tail, schema", async () => {
    const dir = makeTempDir("dirgha-guard-tamper-");
    const logPath = join(dir, "log.jsonl");
    const { cwd, home } = makeGuard();
    const log = createGuardDecisionLog({
      path: logPath,
      now: () => new Date("2026-12-19T00:00:00.000Z"),
      decisionId: (() => {
        let n = 0;
        return () => `dec-${n++}`;
      })(),
      auditWriter: async () => {},
    });
    const guard = createGuard({ cwd, homeDir: home, policyVersion: "tamper.v1" });
    const calls: GuardCall[] = [
      { tool: "fs_read", action: "read", target: "src/a.ts" },
      { tool: "shell", action: "exec", target: "echo hi" },
      { tool: "fs_write", action: "write", target: "src/b.ts" },
    ];
    const records: GuardDecisionLogRecord[] = [];
    for (const call of calls) {
      records.push(
        await log.append({
          decision: guard.check(call),
          call,
          module: "dirgha-cli",
        }),
      );
    }
    const lines = readFileSync(logPath, "utf8").trim().split("\n");
    expect(lines).toHaveLength(3);
    const valid = verifyDecisionLogText(lines.join("\n") + "\n");
    expect(valid).toMatchObject({ valid: true, count: 3, head: records[2]!.hash });

    // 1. Edit a field without rehashing.
    const edited = lines.map((line, i) =>
      i === 0 ? line.replace("src/a.ts", "src/evil.ts") : line,
    );
    expect(verifyDecisionLogText(edited.join("\n"))).toMatchObject({
      valid: false,
      reason: "hash_mismatch_at_seq_0",
      brokenAtSeq: 0,
    });

    // 2. Delete the middle line -> seq gap.
    expect(verifyDecisionLogText([lines[0], lines[2]].join("\n"))).toMatchObject({
      valid: false,
      reason: "seq_gap_at_seq_1",
      brokenAtSeq: 1,
    });

    // 3. Reorder lines -> seq gap / prev mismatch.
    const reordered = verifyDecisionLogText([lines[1], lines[0], lines[2]].join("\n"));
    expect(reordered.valid).toBe(false);

    // 4. Recompute one record's hash after editing, without fixing the next link.
    const r0 = JSON.parse(lines[0]!) as GuardDecisionLogRecord;
    const tampered0: GuardDecisionLogRecord = { ...r0, resource: "src/evil.ts" };
    tampered0.hash = computeDecisionLogRecordHash(tampered0);
    expect(
      verifyDecisionLogText([JSON.stringify(tampered0), lines[1], lines[2]].join("\n")),
    ).toMatchObject({ valid: false, reason: "prev_hash_mismatch_at_seq_1" });

    // 5. Truncated tail is a valid prefix unless the expected head is pinned.
    expect(verifyDecisionLogText(lines.slice(0, 2).join("\n"))).toMatchObject({
      valid: true,
      count: 2,
      truncation_unchecked: true,
    });
    expect(
      verifyDecisionLogText(lines.slice(0, 2).join("\n"), {
        expectedHead: records[2]!.hash,
      }),
    ).toMatchObject({ valid: false, reason: "head_mismatch" });

    // 6. Malformed JSON line.
    expect(
      verifyDecisionLogText([lines[0], "{not json", lines[2]].join("\n")),
    ).toMatchObject({ valid: false, reason: "malformed_json_at_line_2" });

    // 7. Unsupported schema/version.
    const badSchema = { ...records[0], schema: "other.schema.v9" };
    expect(verifyDecisionLogRecords([badSchema as GuardDecisionLogRecord])).toMatchObject({
      valid: false,
      reason: "unsupported_schema_at_seq_0",
    });
    const badVersion = { ...records[0], v: 2 };
    expect(verifyDecisionLogRecords([badVersion as unknown as GuardDecisionLogRecord])).toMatchObject({
      valid: false,
      reason: "unsupported_version_at_seq_0",
    });

    // 8. Construction refuses to extend a tampered file.
    const tamperedPath = join(dir, "tampered.jsonl");
    writeFileSync(tamperedPath, edited.join("\n") + "\n", "utf8");
    expect(() => createGuardDecisionLog({ path: tamperedPath })).toThrow(
      /guard_decision_log_invalid/,
    );
  });
});

describe("Guard module adapters", () => {
  it("round-trips a Savvy MCP tool call through decision, explain, log and audit", async () => {
    const dir = makeTempDir("dirgha-guard-adapter-");
    const logPath = join(dir, "guard.jsonl");
    const { cwd, home } = makeGuard();
    const guard = createGuard({ cwd, homeDir: home, policyVersion: "adapter.v1" });
    const auditEntries: DecisionAuditEntry[] = [];
    const log = createGuardDecisionLog({
      path: logPath,
      now: () => new Date("2026-12-19T00:00:00.000Z"),
      decisionId: () => "dec-savvy",
      auditWriter: async (entry) => {
        auditEntries.push(entry as unknown as DecisionAuditEntry);
      },
    });
    const adapter = createSavvyGuardAdapter({ guard, log, cwd });
    expect(adapter.module).toBe("savvy");

    const mcpCall = {
      id: "mcp-1",
      name: "savvy_act",
      arguments: {
        target: "click delete",
        apiKey: "sk-canary-1234567890",
      },
    };
    const checkA = adapter.check(mcpCall);
    const checkB = adapter.check(mcpCall);
    expect(JSON.stringify(checkA)).toBe(JSON.stringify(checkB));
    expect(checkA.effect).toBe("ask");
    expect(checkA.ruleIds).toEqual(["exec-default"]);
    expect(checkA.trace.inputs.input).toEqual({
      target: "click delete",
      apiKey: "[MASKED]",
    });
    expect(verifyGuardTrace(checkA.trace).valid).toBe(true);

    const outcome = await adapter.enforce(mcpCall, {
      sessionId: "s1",
      mode: "enforce",
      approvalMode: "ask",
      latencyMs: 2,
    });
    expect(outcome.logged).toBe(true);
    expect(outcome.auditError).toBeUndefined();
    expect(outcome.decision).toEqual(checkA);
    expect(outcome.logRecord).toMatchObject({
      schema: GUARD_DECISION_LOG_SCHEMA,
      module: "savvy",
      tool: "savvy_act",
    });
    expect(outcome.logRecord?.resource).toBe("click delete");
    expect(outcome.logRecord?.inputs).toEqual({
      tool: "savvy_act",
      action: "exec",
      target: "click delete",
      input: { target: "click delete", apiKey: "[MASKED]" },
    });
    expect(outcome.logRecord?.masking.applied).toBe(true);
    expect(readFileSync(logPath, "utf8")).not.toContain("sk-canary-1234567890");
    expect(verifyDecisionLogFile(logPath)).toMatchObject({
      valid: true,
      count: 1,
      head: outcome.logRecord?.hash,
    });
    expect(auditEntries).toHaveLength(1);
    expect(auditEntries[0]).toMatchObject({
      kind: "permission_decision",
      tool: "savvy_act",
      action: "exec",
      resource: "click delete",
      decision: "ask",
      resolution: "policy",
      ruleIds: ["exec-default"],
      mode: "enforce",
      approvalMode: "ask",
      sessionId: "s1",
      callId: "mcp-1",
      guard: {
        schema: GUARD_DECISION_LOG_SCHEMA,
        seq: 0,
        hash: outcome.logRecord?.hash,
      },
    });
  });

  it("round-trips Dirgha CLI/runner tool calls and MCP tool calls", async () => {
    const dir = makeTempDir("dirgha-guard-adapter-");
    const logPath = join(dir, "guard.jsonl");
    const { cwd, home } = makeGuard();
    const guard = createGuard({ cwd, homeDir: home, policyVersion: "adapter.v1" });
    const log = createGuardDecisionLog({
      path: logPath,
      now: () => new Date("2026-12-19T00:00:00.000Z"),
      decisionId: (() => {
        let n = 0;
        return () => `dec-${n++}`;
      })(),
      auditWriter: async () => {},
    });
    const toolAdapter = createToolCallGuardAdapter({ guard, log, cwd });
    expect(toolAdapter.module).toBe("dirgha-cli");

    const shellOutcome = await toolAdapter.enforce({
      id: "tool-1",
      name: "shell",
      input: { command: "rm -rf build" },
    });
    expect(shellOutcome.logged).toBe(true);
    expect(shellOutcome.decision.effect).toBe("ask");
    expect(shellOutcome.decision.ruleIds).toEqual([
      "exec-danger-force",
      "exec-default",
    ]);
    expect(shellOutcome.logRecord?.module).toBe("dirgha-cli");
    expect(shellOutcome.logRecord?.callId).toBe("tool-1");

    const keyOutcome = await toolAdapter.enforce({
      id: "tool-2",
      name: "fs_read",
      input: { path: "data/keys/lokahi_ed25519.key" },
    });
    expect(keyOutcome.logged).toBe(true);
    expect(keyOutcome.decision.effect).toBe("deny");
    expect(keyOutcome.decision.ruleIds).toEqual(["audit-credential-protected"]);

    const mcpAdapter = createMcpGuardAdapter({ guard, log, cwd });
    expect(mcpAdapter.module).toBe("mcp");
    const writeOutcome = await mcpAdapter.enforce({
      id: "mcp-2",
      name: "fs_write",
      arguments: { path: "../outside.txt" },
    });
    expect(writeOutcome.logged).toBe(true);
    expect(writeOutcome.decision.effect).toBe("deny");
    expect(writeOutcome.decision.ruleIds).toEqual(["write-outside-cwd"]);
    expect(writeOutcome.logRecord?.module).toBe("mcp");
    expect(writeOutcome.logRecord?.seq).toBe(2);
    expect(verifyDecisionLogFile(logPath)).toMatchObject({
      valid: true,
      count: 3,
      head: writeOutcome.logRecord?.hash,
    });
  });

  it("supports the adapter contract for module-specific rule sets", async () => {
    const { cwd, home, guard: baseGuard } = makeGuard();
    // Module-specific rules merge into the same deny-wins engine.
    const sanchoGuard = createGuard({
      cwd,
      homeDir: home,
      policyVersion: "sancho-safety.v1",
      rules: [
        {
          id: "sancho.safety.prescribe",
          action: "*",
          resource: "prescription",
          effect: "deny",
          reason: "prescription requires clinician approval",
        },
      ],
    });
    expect(baseGuard.policyVersion).not.toBe(sanchoGuard.policyVersion);
    const sanchoAdapter = createGuardAdapter<{ rule: string; patient: string }>({
      module: "sancho",
      guard: sanchoGuard,
      translate: (call) => ({
        tool: "sancho_safety",
        action: "write",
        target: call.rule === "prescribe" ? "prescription" : call.rule,
        inputs: { patient: call.patient },
      }),
    });
    const denied = sanchoAdapter.check({ rule: "prescribe", patient: "alice@example.com" });
    expect(denied.effect).toBe("deny");
    expect(denied.ruleIds).toEqual(["sancho.safety.prescribe"]);
    expect(denied.trace.inputs.input).toEqual({ patient: "[EMAIL]" });

    const mailAdapter = createGuardAdapter<{ action: string; to: string }>({
      module: "machine-mail",
      guard: baseGuard,
      translate: (call) => ({
        tool: "mail_send",
        action: "network",
        target: call.to,
        inputs: { to: call.to },
      }),
    });
    const mailDecision = mailAdapter.check({
      action: "send",
      to: "bob@example.com",
    });
    expect(mailDecision.effect).toBe("ask");
    expect(mailDecision.ruleIds).toEqual(["network-default"]);
    expect(mailDecision.trace.inputs.input).toEqual({ to: "[EMAIL]" });
  });

  it("fails closed when the decision log or audit write fails", async () => {
    const { cwd, home } = makeGuard();
    const guard = createGuard({ cwd, homeDir: home, policyVersion: "fail.v1" });
    const failingLog = createGuardDecisionLog({
      writer: async () => {
        throw new Error("disk full");
      },
      auditWriter: async () => {},
    });
    const adapter = createToolCallGuardAdapter({ guard, log: failingLog, cwd });

    const allowOutcome = await adapter.enforce({
      id: "a1",
      name: "fs_read",
      input: { path: "src/index.ts" },
    });
    expect(allowOutcome.logged).toBe(false);
    expect(allowOutcome.auditError).toContain("disk full");
    expect(allowOutcome.decision.effect).toBe("deny");
    expect(allowOutcome.decision.ruleIds).toEqual(["guard.audit_unavailable"]);
    expect(allowOutcome.decision.reason).toContain("audit_unavailable");

    const denyOutcome = await adapter.enforce({
      id: "a2",
      name: "fs_write",
      input: { path: "../escape.txt" },
    });
    expect(denyOutcome.logged).toBe(false);
    expect(denyOutcome.decision.effect).toBe("deny");
    expect(denyOutcome.decision.ruleIds).toEqual(["write-outside-cwd"]);

    // Audit failure after a successful log write also fails closed for allow.
    const lines: string[] = [];
    const auditFailLog = createGuardDecisionLog({
      writer: async (line) => {
        lines.push(line);
      },
      auditWriter: async () => {
        throw new Error("audit unwritable");
      },
    });
    const auditFailAdapter = createToolCallGuardAdapter({
      guard,
      log: auditFailLog,
      cwd,
    });
    const outcome = await auditFailAdapter.enforce({
      id: "a3",
      name: "fs_read",
      input: { path: "src/index.ts" },
    });
    expect(outcome.logged).toBe(false);
    expect(outcome.decision.effect).toBe("deny");
    expect(outcome.decision.ruleIds).toEqual(["guard.audit_unavailable"]);
    expect(lines).toHaveLength(1);
  });
});

const GOLDEN_EXPLAIN_VECTOR = {
  schemaVersion: GUARD_EXPLAIN_SCHEMA,
  decisiveRuleId: "exec-danger-force",
  ruleIds: ["exec-danger-force", "exec-default"],
  inputs: {
    action: "exec",
    input: {
      command: "rm -rf build",
      contact: "[EMAIL]",
      token: "[MASKED]",
    },
    target: "rm -rf build",
    tool: "shell",
  },
  inputsDigest:
    "30dddc1e57bc2deca2a6525fa2dacd3e011ea7dd580c4641e4677bb3195fd9d7",
  masking: { applied: true, redactions: 2 },
  steps: [
    {
      action: "exec",
      effect: "ask",
      matched: true,
      ruleId: "exec-danger-force",
      source: "builtin",
    },
    {
      action: "exec",
      effect: "ask",
      matched: true,
      ruleId: "exec-default",
      source: "builtin",
    },
  ],
  traceHash:
    "d5450f88be0f1948603cfaa4d4d7b9e8c74ce5c18cf67b3f7582bd19d10c5f22",
  traceId:
    "sha256:8a7223407f977db7ea4bebc224239700e58a4d313a5ffc9207ecfb23d35d50d7",
};
