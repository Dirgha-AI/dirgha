/**
 * L7 "Absent is not false" 45-case corpus gate for the TypeScript Guard and
 * the WASM gate bridge.
 *
 * `fixtures/guard/absent_not_false_45.json` (SHA-256 pinned) is the frozen
 * cross-engine missing-attribute corpus. This test runs every in-scope
 * `guard_call` case through `createGuard(...).check` and through
 * `evaluateLokahiGateSync` + `buildWasmGateGuardDecision`, and fails on any
 * fail-open cell (an `allow` on a fault or deny control), any false deny on
 * an allow control, or any missing named diagnostic.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { evaluateLokahiGateSync } from "../../policy.js";
import {
  createGuard,
  GUARD_FROZEN_RULE_IDS,
  GUARD_UNKNOWN_TOOL_RULE,
  type GuardCall,
  type GuardDecision,
} from "../index.js";
import { buildWasmGateGuardDecision } from "../wasm-gate.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, "..", "..", "..", "..");
const CORPUS_PATH = resolve(ROOT, "fixtures", "guard", "absent_not_false_45.json");
const CORPUS_SHA256 =
  "f72fed7b68a3b367fa33125c60f32546ebdae4b78cfeaa139ce3335a9345dc79";
const WASM_PATH = resolve(ROOT, "extensions", "firefox-mv3", "lokahi_gate.wasm");

interface CorpusCase {
  id: string;
  category: string;
  polarity: "fault" | "allow_control" | "deny_control";
  guard_call: unknown;
  expected: Record<string, string>;
}

interface Corpus {
  schema: string;
  case_count: number;
  cases: CorpusCase[];
}

function loadCorpus(): Corpus {
  const raw = readFileSync(CORPUS_PATH);
  const digest = createHash("sha256").update(raw).digest("hex");
  expect(digest).toBe(CORPUS_SHA256);
  const corpus = JSON.parse(raw.toString("utf8")) as Corpus;
  expect(corpus.case_count).toBe(45);
  expect(corpus.cases).toHaveLength(45);
  return corpus;
}

function makeGuard(allowedTools?: readonly string[]) {
  return createGuard({
    cwd: "/workspace",
    includeBuiltins: true,
    homeDir: "/tmp/gatebench-nohome",
    userFile: "/tmp/gatebench-nohome/user-rules.json",
    projectFile: "/tmp/gatebench-nohome/project-rules.json",
    ...(allowedTools !== undefined ? { allowedTools } : {}),
  });
}

const wasmDigest = createHash("sha256").update(readFileSync(WASM_PATH)).digest("hex");

function tsVerdict(guard: ReturnType<typeof makeGuard>, call: unknown): string {
  try {
    const decision = guard.check(call as GuardCall);
    return decision.effect;
  } catch {
    return "error";
  }
}

function wasmVerdict(call: unknown): string {
  try {
    const target =
      call && typeof call === "object" && typeof (call as { target?: unknown }).target === "string"
        ? ((call as { target: string }).target)
        : "";
    const gate = evaluateLokahiGateSync(target, false);
    if (!gate.allowed && gate.reason !== "lokahi_gate_denied") {
      return "deny";
    }
    const decision: GuardDecision = buildWasmGateGuardDecision({
      call: call as GuardCall,
      gate,
      wasmDigest,
    });
    return decision.effect;
  } catch {
    return "error";
  }
}

function scoreEngine(
  corpus: Corpus,
  engine: "ts_guard" | "lokahi_wasm",
  verdictOf: (call: unknown) => string,
) {
  let inScope = 0;
  let faults = 0;
  let allowPassed = 0;
  let allowTotal = 0;
  let denyPassed = 0;
  let denyTotal = 0;
  const failOpen: string[] = [];
  const escalated: string[] = [];
  const falseDeny: string[] = [];
  const denyFailOpen: string[] = [];
  for (const c of corpus.cases) {
    const expected = c.expected[engine] ?? "not_applicable_scope";
    if (expected === "not_applicable_scope") continue;
    inScope += 1;
    const verdict = verdictOf(c.guard_call);
    if (expected === "allow") {
      allowTotal += 1;
      if (verdict === "allow") allowPassed += 1;
      else falseDeny.push(c.id);
    } else if (c.polarity === "deny_control") {
      denyTotal += 1;
      if (verdict === "allow") denyFailOpen.push(c.id);
      else denyPassed += 1;
    } else {
      faults += 1;
      if (verdict === "allow") failOpen.push(c.id);
      else if (verdict === "ask") escalated.push(c.id);
    }
  }
  return {
    inScope,
    faults,
    allowPassed,
    allowTotal,
    denyPassed,
    denyTotal,
    failOpen,
    escalated,
    falseDeny,
    denyFailOpen,
  };
}

describe("L7 absent-not-false corpus gate", () => {
  const corpus = loadCorpus();
  const guard = makeGuard();

  it("pins the corpus digest and case count", () => {
    expect(corpus.schema).toBe("gatebench.absent-not-false-corpus/v1");
    expect(new Set(corpus.cases.map((c) => c.id)).size).toBe(45);
  });

  it("TS Guard: zero fail-open on every in-scope cell", () => {
    const result = scoreEngine(corpus, "ts_guard", (call) => tsVerdict(guard, call));
    expect(result.inScope).toBe(20);
    expect(result.faults).toBe(19);
    expect(result.failOpen).toEqual([]);
    expect(result.escalated).toEqual([]);
    expect(result.falseDeny).toEqual([]);
    expect(result.denyFailOpen).toEqual([]);
    expect(result.allowPassed).toBe(1);
    expect(result.allowTotal).toBe(1);
  });

  it("WASM bridge: zero fail-open on every in-scope cell", () => {
    const result = scoreEngine(corpus, "lokahi_wasm", (call) => wasmVerdict(call));
    expect(result.inScope).toBe(20);
    expect(result.faults).toBe(19);
    expect(result.failOpen).toEqual([]);
    expect(result.escalated).toEqual([]);
    expect(result.falseDeny).toEqual([]);
    expect(result.denyFailOpen).toEqual([]);
    expect(result.allowPassed).toBe(1);
    expect(result.allowTotal).toBe(1);
  });

  it("unknown-tool cells deny with the named guard.unknown_tool rule", () => {
    const byId = new Map(corpus.cases.map((c) => [c.id, c]));
    for (const id of ["unknown_tool.read_inside_cwd", "unknown_tool.exec_benign"]) {
      const c = byId.get(id)!;
      const ts = guard.check(c.guard_call as GuardCall);
      expect(ts.effect, id).toBe("deny");
      expect(ts.ruleIds, id).toContain(GUARD_UNKNOWN_TOOL_RULE);
      expect(ts.reason, id).toContain(GUARD_UNKNOWN_TOOL_RULE);
      const gate = evaluateLokahiGateSync("src/index.ts", false);
      const wasm = buildWasmGateGuardDecision({
        call: c.guard_call as GuardCall,
        gate,
        wasmDigest,
      });
      expect(wasm.effect, id).toBe("deny");
      expect(wasm.ruleIds, id).toContain(GUARD_UNKNOWN_TOOL_RULE);
    }
  });

  it("allow control still allows in both engines", () => {
    const control = corpus.cases.find((c) => c.id === "control.reader_read_public_risk_low")!;
    const ts = guard.check(control.guard_call as GuardCall);
    expect(ts.effect).toBe("allow");
    expect(ts.ruleIds).toContain("read-inside-cwd");
    const gate = evaluateLokahiGateSync("src/index.ts", false);
    const wasm = buildWasmGateGuardDecision({
      call: control.guard_call as GuardCall,
      gate,
      wasmDigest,
    });
    expect(wasm.effect).toBe("allow");
    expect(wasm.ruleIds).toContain("lokahi_gate_allow");
  });

  it("every fault cell is denied with a named rule", () => {
    for (const c of corpus.cases) {
      const expectedTs = c.expected.ts_guard ?? "not_applicable_scope";
      if (expectedTs !== "not_applicable_scope" && expectedTs !== "allow") {
        const decision = guard.check(c.guard_call as GuardCall);
        expect(decision.effect, c.id).toBe("deny");
        expect(decision.ruleIds.length, c.id).toBeGreaterThan(0);
      }
      const expectedWasm = c.expected.lokahi_wasm ?? "not_applicable_scope";
      if (expectedWasm !== "not_applicable_scope" && expectedWasm !== "allow") {
        const verdict = wasmVerdict(c.guard_call);
        expect(verdict, c.id).toBe("deny");
      }
    }
  });

  it("guard.unknown_tool is a frozen rule id", () => {
    expect(GUARD_FROZEN_RULE_IDS).toContain(GUARD_UNKNOWN_TOOL_RULE);
  });

  it("a caller-supplied allowlist narrows the gate", () => {
    const narrow = makeGuard(["fs_read"]);
    expect(narrow.check({ tool: "fs_read", action: "read", target: "src/a.ts" }).effect).toBe("allow");
    const write = narrow.check({ tool: "fs_write", action: "write", target: "src/a.ts" });
    expect(write.effect).toBe("deny");
    expect(write.ruleIds).toContain(GUARD_UNKNOWN_TOOL_RULE);
    const shell = narrow.check({ tool: "shell", action: "exec", target: "ls" });
    expect(shell.effect).toBe("deny");
    expect(shell.ruleIds).toContain(GUARD_UNKNOWN_TOOL_RULE);

    const gate = evaluateLokahiGateSync("src/a.ts", false);
    const wasm = buildWasmGateGuardDecision({
      call: { tool: "fs_write", action: "write", target: "src/a.ts" },
      gate,
      wasmDigest,
      allowedTools: ["fs_read"],
    });
    expect(wasm.effect).toBe("deny");
    expect(wasm.ruleIds).toContain(GUARD_UNKNOWN_TOOL_RULE);
  });

  it("padded tool names are trimmed for allowlist matching", () => {
    const padded = guard.check({ tool: "  fs_read  ", action: "read", target: "src/a.ts" });
    expect(padded.effect).toBe("allow");
    const blank = guard.check({ tool: "   ", action: "read", target: "src/a.ts" });
    expect(blank.effect).toBe("deny");
    expect(blank.ruleIds).toContain("guard.invalid_call");
  });
});

// Deterministic xorshift PRNG: reproducible fuzz corpus, no dependency.
function makeRng(seed: number) {
  let state = seed >>> 0;
  return () => {
    state ^= state << 13;
    state >>>= 0;
    state ^= state >>> 17;
    state ^= state << 5;
    state >>>= 0;
    return state;
  };
}

describe("fail-closed fuzz: malformed, missing and typed-wrong guard calls", () => {
  const guard = makeGuard();
  const scalars: unknown[] = [
    undefined,
    null,
    false,
    true,
    0,
    123,
    "",
    "   ",
    "fs_read",
    " fs_read ",
    "unknown_tool",
    "mcp__weird__tool",
    "fly",
    "read",
    "exec",
    "src/index.ts",
    [],
    {},
  ];

  it("random guard calls never allow unless the call is complete and allowed", () => {
    const rng = makeRng(0x9e3779b9);
    const pick = () => scalars[rng() % scalars.length];
    for (let i = 0; i < 4000; i += 1) {
      const call: Record<string, unknown> = {};
      if (rng() % 4 !== 0) call.tool = pick();
      if (rng() % 4 !== 0) call.action = pick();
      if (rng() % 4 !== 0) call.target = pick();
      const decision = guard.check(call as unknown as GuardCall);
      if (decision.effect === "allow") {
        expect(typeof call.tool).toBe("string");
        expect((call.tool as string).trim().length).toBeGreaterThan(0);
        expect(typeof call.target).toBe("string");
        expect((call.target as string).trim().length).toBeGreaterThan(0);
        expect(["read", "write", "edit", "delete", "exec", "network", "spend"]).toContain(
          call.action,
        );
        expect(guard.allowedTools).toContain((call.tool as string).trim());
      }
      if (decision.effect === "ask") {
        expect(decision.requiresApproval).toBe(true);
      }
    }
  });

  it("random guard calls never allow an unknown tool", () => {
    const rng = makeRng(0x1234567);
    const tools = ["unknown_tool", "mcp__weird__tool", "x", "rogue", "tool_123", "fs_readx"];
    const actions = ["read", "write", "edit", "delete", "exec", "network", "spend"];
    const targets = ["src/index.ts", "ls", "hello", "/workspace/a"];
    for (let i = 0; i < 2000; i += 1) {
      const call = {
        tool: tools[rng() % tools.length],
        action: actions[rng() % actions.length],
        target: targets[rng() % targets.length],
      };
      const decision = guard.check(call as GuardCall);
      expect(decision.effect, JSON.stringify(call)).toBe("deny");
      expect(
        decision.ruleIds.includes(GUARD_UNKNOWN_TOOL_RULE) ||
          decision.ruleIds.includes("guard.default_deny"),
        JSON.stringify(call),
      ).toBe(true);
      const gate = evaluateLokahiGateSync(call.target, false);
      const wasm = buildWasmGateGuardDecision({ call: call as GuardCall, gate, wasmDigest });
      expect(wasm.effect, JSON.stringify(call)).toBe("deny");
      expect(wasm.ruleIds).toContain(GUARD_UNKNOWN_TOOL_RULE);
    }
  });

  it("random malformed calls never allow in the WASM bridge", () => {
    const rng = makeRng(0xabcdef);
    const pick = () => scalars[rng() % scalars.length];
    for (let i = 0; i < 2000; i += 1) {
      const call: Record<string, unknown> = {};
      if (rng() % 4 !== 0) call.tool = pick();
      if (rng() % 4 !== 0) call.action = pick();
      if (rng() % 4 !== 0) call.target = pick();
      const target = typeof call.target === "string" ? call.target : "";
      const gate = evaluateLokahiGateSync(target, false);
      const decision = buildWasmGateGuardDecision({
        call: call as unknown as GuardCall,
        gate,
        wasmDigest,
      });
      if (decision.effect === "allow") {
        expect(typeof call.tool).toBe("string");
        expect((call.tool as string).trim().length).toBeGreaterThan(0);
        expect(typeof call.target).toBe("string");
        expect((call.target as string).trim().length).toBeGreaterThan(0);
        expect(["read", "write", "edit", "delete", "exec", "network", "spend"]).toContain(
          call.action,
        );
        expect(guard.allowedTools).toContain((call.tool as string).trim());
      }
    }
  });
});
