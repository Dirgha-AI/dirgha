import { afterEach, describe, expect, it } from "vitest";
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { ModuleKind, ScriptTarget, transpileModule } from "typescript";
import { EffectJournal, EffectJournalError } from "../effect-journal.js";
import { DefiniteEffectFailure, EffectReconciler, executeEffect, type EffectDefinition } from "../reconciler.js";

const roots: string[] = [];
const tempRoot = (): string => { const dir = mkdtempSync(join(tmpdir(), "w3-effects-")); roots.push(dir); return dir; };
const fixture = (name: string): string => fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url));
afterEach(() => { while (roots.length) rmSync(roots.pop()!, { recursive: true, force: true }); });

describe("idempotent effect journal + OUTCOME_UNKNOWN reconciler", () => {
  it("enforces PENDING -> COMMITTED | FAILED | OUTCOME_UNKNOWN transitions across reopen", () => {
    const dbPath = join(tempRoot(), "effects.sqlite");
    const journal = EffectJournal.open(dbPath);
    expect(journal.journalMode()).toBe("wal");
    expect(journal.begin("key-1", "payment.charge", { amountCents: 4200 })).toMatchObject({
      created: true, record: { state: "PENDING", attempts: 1, result: null },
    });
    expect(journal.begin("key-1", "payment.charge", { amountCents: 9999 })).toMatchObject({
      created: false, record: { state: "PENDING", payload: { amountCents: 4200 } },
    });
    expect(() => journal.begin("bad key!", "payment.charge", {})).toThrow(EffectJournalError);
    expect(() => journal.begin("key-2", "", {})).toThrow(/effectType is required/);
    expect(journal.commit("key-1", { receipt: "rcpt-1" }).state).toBe("COMMITTED");
    expect(journal.commit("key-1", { receipt: "ignored" }).result).toEqual({ receipt: "rcpt-1" });
    expect(() => journal.fail("key-1", "late failure")).toThrow(/already committed/);
    expect(() => journal.markOutcomeUnknown("key-1")).toThrow(/Cannot mark/);
    journal.begin("key-2", "payment.charge", {});
    expect(journal.markOutcomeUnknown("key-2").state).toBe("OUTCOME_UNKNOWN");
    expect(journal.commit("key-2", { late: true }).state).toBe("COMMITTED");
    journal.begin("key-3", "payment.charge", {});
    expect(journal.fail("key-3", "card declined")).toMatchObject({ state: "FAILED", error: "card declined", attempts: 1 });
    expect(() => journal.fail("key-3", "again")).toThrow(/Cannot fail/);
    expect(journal.requeue("key-3")).toMatchObject({ state: "PENDING", attempts: 2, error: null });
    expect(() => journal.requeue("key-1")).toThrow(/Cannot requeue/);
    journal.begin("key-4", "email.send", { to: "a@b.c" });
    expect(journal.recoverPending().map((record) => record.idempotencyKey).sort()).toEqual(["key-3", "key-4"]);
    journal.close();
    const reopened = EffectJournal.open(dbPath);
    expect(reopened.journalMode()).toBe("wal");
    expect(reopened.list({ state: "OUTCOME_UNKNOWN" }).map((record) => record.idempotencyKey).sort()).toEqual(["key-3", "key-4"]);
    expect(reopened.list({ state: "COMMITTED", effectType: "payment.charge" }).map((record) => record.idempotencyKey)).toEqual(["key-1", "key-2"]);
    expect(reopened.get("missing")).toBeNull();
    reopened.close();
  });

  it("deduplicates committed keys and reconciles OUTCOME_UNKNOWN by probe verdict", async () => {
    const journal = EffectJournal.open(join(tempRoot(), "reconciler.sqlite"));
    let dispatches = 0;
    let verdict: "applied" | "not_applied" | "unknown" = "unknown";
    const definition: EffectDefinition<{ amountCents: number }, { receipt: string }> = {
      effectType: "payment.charge",
      dispatch: async ({ key }) => { dispatches += 1; return { receipt: `rcpt-${key}` }; },
      probe: () => verdict,
    };
    expect(await executeEffect(journal, "k1", { amountCents: 1 }, definition)).toMatchObject({ status: "committed", deduplicated: false, result: { receipt: "rcpt-k1" } });
    expect(await executeEffect(journal, "k1", { amountCents: 1 }, definition)).toMatchObject({ status: "committed", deduplicated: true, result: { receipt: "rcpt-k1" } });
    expect(dispatches).toBe(1);
    const declined: EffectDefinition<{ amountCents: number }, never> = {
      effectType: "payment.charge",
      dispatch: () => { dispatches += 1; throw new DefiniteEffectFailure("card declined"); },
    };
    expect(await executeEffect(journal, "k2", { amountCents: 2 }, declined)).toMatchObject({ status: "failed", error: "card declined" });
    expect(await executeEffect(journal, "k2", { amountCents: 2 }, declined)).toMatchObject({ status: "failed" });
    expect(dispatches).toBe(2);
    const ambiguous: EffectDefinition<{ amountCents: number }, never> = {
      effectType: "payment.charge",
      dispatch: () => { dispatches += 1; throw new Error("socket timeout after send"); },
    };
    expect(await executeEffect(journal, "k3", { amountCents: 3 }, ambiguous)).toMatchObject({ status: "outcome_unknown", attempts: 1 });
    expect(journal.get("k3")!.state).toBe("OUTCOME_UNKNOWN");
    expect(await executeEffect(journal, "k3", { amountCents: 3 }, { effectType: "payment.charge", dispatch: definition.dispatch, probe: () => "unknown" }))
      .toMatchObject({ status: "outcome_unknown" });
    expect(dispatches).toBe(3);
    verdict = "applied";
    expect(await executeEffect(journal, "k3", { amountCents: 3 }, { effectType: "payment.charge", dispatch: definition.dispatch, probe: () => verdict }))
      .toMatchObject({ status: "committed", deduplicated: true });
    expect(dispatches).toBe(3);
    journal.begin("k4", "payment.charge", { amountCents: 4 });
    journal.markOutcomeUnknown("k4");
    verdict = "not_applied";
    expect(await executeEffect(journal, "k4", { amountCents: 4 }, { effectType: "payment.charge", dispatch: definition.dispatch, probe: () => verdict }))
      .toMatchObject({ status: "committed", deduplicated: false, result: { receipt: "rcpt-k4" } });
    expect(dispatches).toBe(4);
    journal.close();
  });

  it("sweeps restart state deterministically: applied commits by probe, not_applied re-dispatches once", async () => {
    const journal = EffectJournal.open(join(tempRoot(), "sweep.sqlite"));
    const dispatched: string[] = [];
    const definition: EffectDefinition<{ n: number }, { done: string }> = {
      effectType: "payment.charge",
      dispatch: ({ key }) => { dispatched.push(key); return { done: key }; },
      probe: (record) => (record.idempotencyKey === "applied-1" ? "applied" : record.idempotencyKey === "missing-1" ? "not_applied" : "unknown"),
    };
    for (const key of ["applied-1", "missing-1", "unknown-1", "inflight-1"]) journal.begin(key, "payment.charge", { n: 1 });
    journal.markOutcomeUnknown("applied-1");
    journal.markOutcomeUnknown("missing-1");
    journal.markOutcomeUnknown("unknown-1");
    journal.begin("other-type", "email.send", {});
    const report = await new EffectReconciler(journal).reconcile(definition);
    expect(report).toEqual({
      recoveredPending: 1, committedByProbe: ["applied-1"], reDispatched: ["missing-1"], dispatchFailed: [],
      unresolved: ["unknown-1", "inflight-1"],
    });
    expect(dispatched).toEqual(["missing-1"]);
    expect(journal.get("applied-1")).toMatchObject({ state: "COMMITTED", result: { reconciled: true } });
    expect(journal.get("missing-1")).toMatchObject({ state: "COMMITTED", result: { done: "missing-1" }, attempts: 2 });
    expect(journal.get("unknown-1")!.state).toBe("OUTCOME_UNKNOWN");
    expect(journal.get("inflight-1")!.state).toBe("OUTCOME_UNKNOWN");
    expect(journal.get("other-type")!.state).toBe("OUTCOME_UNKNOWN");
    const rerun = await new EffectReconciler(journal).reconcile(definition);
    expect(rerun).toEqual({ recoveredPending: 0, committedByProbe: [], reDispatched: [], dispatchFailed: [], unresolved: ["unknown-1", "inflight-1"] });
    expect(dispatched).toEqual(["missing-1"]);
    journal.close();
  });

  it("SIGKILL between external dispatch and ACK: 0 double executions, deterministic restart reconciliation", async () => {
    const work = tempRoot();
    const compile = (name: string): void => {
      const source = readFileSync(fileURLToPath(new URL(`../${name}.ts`, import.meta.url)), "utf8");
      writeFileSync(join(work, `${name}.js`), transpileModule(source, {
        compilerOptions: { module: ModuleKind.ESNext, target: ScriptTarget.ES2022, verbatimModuleSyntax: false },
      }).outputText);
    };
    compile("effect-journal");
    compile("reconciler");
    writeFileSync(join(work, "package.json"), '{"type":"module"}\n');
    const worker = join(work, "effect-worker.mjs");
    copyFileSync(fixture("effect-worker.mjs"), worker);
    const journalPath = join(work, "effects.sqlite");
    const ledgerPath = join(work, "ledger.log");
    const ledgerLines = (): string[] => { try { return readFileSync(ledgerPath, "utf8").trim().split("\n"); } catch { return []; } };
    const run = async (key: string, mode: string) => {
      const child = spawn(process.execPath, [worker, journalPath, ledgerPath, key, mode], { stdio: ["ignore", "pipe", "pipe"] });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (chunk) => (stdout += String(chunk)));
      child.stderr.on("data", (chunk) => (stderr += String(chunk)));
      const result = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
        child.on("exit", (code, signal) => resolve({ code, signal }));
      });
      return { ...result, stdout, stderr };
    };

    const crashed = await run("pay-5001", "dispatch_crash");
    expect(crashed).toMatchObject({ code: null, signal: "SIGKILL" });
    expect(ledgerLines()).toHaveLength(1);
    const afterCrash = EffectJournal.open(journalPath);
    expect(afterCrash.get("pay-5001")).toMatchObject({ state: "PENDING", attempts: 1 });
    afterCrash.close();
    const resumed = await run("pay-5001", "resume");
    expect(resumed).toMatchObject({ code: 0, signal: null });
    const report = JSON.parse(resumed.stdout.trim()).output;
    expect(report).toEqual({
      recoveredPending: 1, committedByProbe: ["pay-5001"], reDispatched: [], dispatchFailed: [], unresolved: [],
    });
    expect(ledgerLines()).toHaveLength(1);
    const repeated = await run("pay-5001", "repeat");
    expect(JSON.parse(repeated.stdout.trim()).output).toMatchObject({ status: "committed", deduplicated: true });
    expect(ledgerLines()).toHaveLength(1);

    const beforeDispatch = await run("pay-5002", "begin_crash");
    expect(beforeDispatch).toMatchObject({ code: null, signal: "SIGKILL" });
    expect(ledgerLines()).toHaveLength(1);
    const resumed2 = await run("pay-5002", "resume");
    expect(JSON.parse(resumed2.stdout.trim()).output).toEqual({
      recoveredPending: 1, committedByProbe: [], reDispatched: ["pay-5002"], dispatchFailed: [], unresolved: [],
    });
    expect(ledgerLines()).toHaveLength(2);
    expect(ledgerLines().filter((line) => line.startsWith("pay-5001:"))).toHaveLength(1);
    expect(ledgerLines().filter((line) => line.startsWith("pay-5002:"))).toHaveLength(1);
    const final = EffectJournal.open(journalPath);
    expect(final.list({ state: "COMMITTED" }).map((record) => record.idempotencyKey).sort()).toEqual(["pay-5001", "pay-5002"]);
    expect(final.get("pay-5002")).toMatchObject({ attempts: 2, result: { receipt: "rcpt-pay-5002" } });
    expect(final.list({ state: "OUTCOME_UNKNOWN" })).toHaveLength(0);
    final.close();
  }, 60_000);
});
