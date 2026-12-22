/**
 * Secret broker x durable runner integration.
 *
 * The shell tool's runner branch (DIRGHA_DURABLE_RUNNER=1 or an injected
 * runner) is the second sanctioned path to a credential. These tests use
 * the real `shellTool`, the real `DurableRunner` and the real
 * `SecretBroker`:
 *
 *   - a granted secret reaches the adapter's job env for that run only,
 *   - no grant (or an expired/revoked grant, or another session) means the
 *     secret is absent from the job env,
 *   - the journal stores the key as `[redacted]` — never the value,
 *   - a resumed run cannot reconstruct a brokered value without a
 *     resolver, so it fails closed instead of running unauthenticated.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { SecretBroker } from "../../safety/sandbox/secrets.js";
import { shellTool } from "../../tools/shell.js";
import type { ToolContext } from "../../tools/registry.js";
import { resetAgentRunnerForTests } from "../agent-bridge.js";
import { DurableRunner } from "../durable-runner.js";
import { MemoryJournalStore } from "../journal.js";
import type { AdapterJob } from "../iface.js";
import { CrashStore, ScriptedAdapter, eventually, okResult } from "./test-doubles.js";

const SENTINEL = "TEST_SENTINEL_BROKER_VALUE_do-not-log";
const SESSION = "sess-runner-1";
const INV = "call-runner-1";
const SECRET_NAME = "TEST_API_TOKEN";
const BASE_ENV = { PATH: "/usr/bin:/bin", LANG: "C" };

const tmpDirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "dirgha-runner-secrets-"));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tmpDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  resetAgentRunnerForTests();
});

interface Harness {
  adapter: ScriptedAdapter;
  runner: DurableRunner;
  store: MemoryJournalStore;
  cwd: string;
}

function harness(): Harness {
  const adapter = new ScriptedAdapter(async () => okResult("ok"));
  const store = new MemoryJournalStore();
  const runner = new DurableRunner({ store, adapter });
  return { adapter, runner, store, cwd: tempDir() };
}

function brokerWithSecret(now?: () => number): SecretBroker {
  const broker = new SecretBroker(now ? { now } : {});
  broker.register(SESSION, SECRET_NAME, SENTINEL);
  return broker;
}

function context(
  h: Harness,
  opts: {
    broker?: SecretBroker;
    sessionId?: string;
    invocationId?: string;
    env?: Record<string, string>;
  } = {},
): ToolContext {
  return {
    cwd: h.cwd,
    env: opts.env ?? BASE_ENV,
    sessionId: opts.sessionId ?? SESSION,
    signal: new AbortController().signal,
    sandbox: null,
    sandboxMode: "off",
    runner: h.runner,
    ...(opts.broker ? { secretBroker: opts.broker } : {}),
    invocationId: opts.invocationId ?? INV,
  };
}

/** Run one shell invocation through the real runner branch. */
async function runShell(h: Harness, ctx: ToolContext): Promise<AdapterJob> {
  const before = h.adapter.calls.length;
  await shellTool.execute({ command: "true" }, ctx);
  await eventually(() => h.adapter.calls.length > before);
  return h.adapter.calls[h.adapter.calls.length - 1]!;
}

/** Journal text for the single run in a fresh store. */
async function journalText(store: MemoryJournalStore): Promise<string> {
  const ids = await store.list();
  const records: unknown[] = [];
  for (const id of ids) records.push(await store.read(id));
  return JSON.stringify(records);
}

describe("durable runner + secret broker", () => {
  it("injects a granted secret into the job env", async () => {
    const h = harness();
    const broker = brokerWithSecret();
    broker.grant(SESSION, INV, SECRET_NAME);
    const job = await runShell(h, context(h, { broker }));
    expect(job.env[SECRET_NAME]).toBe(SENTINEL);
    expect(job.env.PATH).toBe(BASE_ENV.PATH);
  });

  it("journal stores the key as [redacted], never the value", async () => {
    const h = harness();
    const broker = brokerWithSecret();
    broker.grant(SESSION, INV, SECRET_NAME);
    await runShell(h, context(h, { broker }));
    const text = await journalText(h.store);
    expect(text).not.toContain(SENTINEL);
    expect(text).toContain("[redacted]");
    expect(text).toContain(SECRET_NAME);
  });

  it("no grant means the brokered secret is absent", async () => {
    const h = harness();
    const broker = brokerWithSecret();
    const job = await runShell(h, context(h, { broker }));
    expect(job.env[SECRET_NAME]).toBeUndefined();
    expect(JSON.stringify(job.env)).not.toContain(SENTINEL);
  });

  it("an expired grant contributes nothing", async () => {
    let t = 1_000;
    const h = harness();
    const broker = brokerWithSecret(() => t);
    broker.grant(SESSION, INV, SECRET_NAME, { ttlMs: 10 });
    t += 11;
    const job = await runShell(h, context(h, { broker }));
    expect(job.env[SECRET_NAME]).toBeUndefined();
  });

  it("a revoked grant contributes nothing", async () => {
    const h = harness();
    const broker = brokerWithSecret();
    broker.revokeGrant(broker.grant(SESSION, INV, SECRET_NAME));
    const job = await runShell(h, context(h, { broker }));
    expect(job.env[SECRET_NAME]).toBeUndefined();
  });

  it("does not bleed a grant across sessions or invocations", async () => {
    const h = harness();
    const broker = brokerWithSecret();
    broker.grant(SESSION, INV, SECRET_NAME);

    const otherSession = await runShell(
      h,
      context(h, { broker, sessionId: "sess-runner-other" }),
    );
    expect(otherSession.env[SECRET_NAME]).toBeUndefined();

    const otherInvocation = await runShell(
      h,
      context(h, { broker, invocationId: "call-runner-other" }),
    );
    expect(otherInvocation.env[SECRET_NAME]).toBeUndefined();

    // The granted pairing still works afterwards.
    const granted = await runShell(h, context(h, { broker }));
    expect(granted.env[SECRET_NAME]).toBe(SENTINEL);
  });

  it("keeps the value out of errors, status text and events", async () => {
    const h = harness();
    const broker = brokerWithSecret();
    broker.grant(SESSION, INV, SECRET_NAME);
    await runShell(h, context(h, { broker }));

    const ids = await h.store.list();
    const info = await h.runner.status(ids[0]!);
    expect(JSON.stringify(info)).not.toContain(SENTINEL);

    // A bad grant names the variable and a code, never the value.
    let message = "";
    try {
      broker.grant(SESSION, INV, "NOT_REGISTERED");
    } catch (err) {
      message = err instanceof Error ? err.message : String(err);
    }
    expect(message).not.toContain(SENTINEL);
    expect(message).toContain("NOT_REGISTERED");
  });

  it("fails closed on resume when the brokered value is gone", async () => {
    const base = new MemoryJournalStore();
    const crash = new CrashStore(base);
    const first = new ScriptedAdapter(async () => okResult("should not run"));
    const runner1 = new DurableRunner({ store: crash, adapter: first });

    const broker = brokerWithSecret();
    broker.grant(SESSION, INV, SECRET_NAME);
    // Die on the first execution step, so only `run.submitted` is durable.
    crash.failOn = (records) => records.some((record) => record.type === "run.started");

    await runner1.submit({
      runKey: "resume-secret",
      command: ["/bin/sh", "-c", "true"],
      cwd: tempDir(),
      env: { ...BASE_ENV, [SECRET_NAME]: SENTINEL },
      secretEnvKeys: [SECRET_NAME],
    });
    await eventually(() => crash.dead);
    await runner1.close();

    // A fresh process: same durable journal, no in-memory live env and no
    // resolver, so the value cannot be reconstructed.
    const second = new ScriptedAdapter(async () => okResult("should not run either"));
    const runner2 = new DurableRunner({ store: base, adapter: second });
    const report = await runner2.recover();
    expect(report.resumed).toBe(1);

    const runId = (await base.list())[0]!;
    const info = await eventually(async () => {
      const status = await runner2.status(runId);
      return status?.status === "failed" ? status : undefined;
    });
    expect(info.error).toContain("missing secret environment");
    expect(second.calls).toHaveLength(0);
    expect(first.calls).toHaveLength(0);
    expect(JSON.stringify(info)).not.toContain(SENTINEL);
  });
});
