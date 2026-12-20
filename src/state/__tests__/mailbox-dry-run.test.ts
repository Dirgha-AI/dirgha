/**
 * Mail-send dry-run: a pure plan that never opens the mailbox, and a
 * fail-closed guard on the real send.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRequire } from "node:module";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Database } from "better-sqlite3";
import {
  Mailbox,
  ensureMailboxSchema,
  planMailboxSend,
  renderMailboxSendPlan,
} from "../mailbox.js";
import { DryRunRefusalError, DRY_RUN_ENV } from "../../safety/dry-run.js";
import { runAgent } from "../../cli/subcommands/agent.js";

const DatabaseCtor = createRequire(import.meta.url)("better-sqlite3") as new (
  path: string,
) => Database;

function memoryMailbox(): Mailbox {
  const db = new DatabaseCtor(":memory:");
  ensureMailboxSchema(db);
  return new Mailbox({ db, log: () => {} });
}

function explodingDb(): Database {
  return new Proxy({} as Database, {
    get() {
      throw new Error("the database must not be touched by a dry-run");
    },
  });
}

const savedDryRun = process.env[DRY_RUN_ENV];

beforeEach(() => {
  delete process.env[DRY_RUN_ENV];
});

afterEach(() => {
  if (savedDryRun === undefined) delete process.env[DRY_RUN_ENV];
  else process.env[DRY_RUN_ENV] = savedDryRun;
});

describe("planMailboxSend", () => {
  it("is pure and deterministic", () => {
    const input = { from: "cli", to: "worker", body: "hello", id: "msg-1" };
    const first = planMailboxSend(input);
    const second = planMailboxSend(input);
    expect(first).toEqual(second);
    expect(first.dryRun).toBe(true);
    expect(first.id).toBe("msg-1");
    expect(first.bytes).toBe(5);
    expect(first.plan.kind).toBe("mail-send");
    expect(first.plan.dispatched).toBe(false);
    expect(renderMailboxSendPlan(first)).toContain("no side effects were performed");
  });

  it("shares validation with send and writes nothing", () => {
    expect(() => planMailboxSend({ from: "bad session!", to: "worker", body: "x" })).toThrow(
      /session id/,
    );
    expect(() => planMailboxSend({ from: "cli", to: "worker", body: "" })).toThrow(/body is required/);
    expect(() =>
      planMailboxSend({ from: "cli", to: "worker", body: "x".repeat(10) }, { maxBodyBytes: 5 }),
    ).toThrow(/cap is 5/);
  });

  it("never touches the database through a Mailbox instance", () => {
    const mailbox = new Mailbox({ db: explodingDb(), log: () => {} });
    const plan = mailbox.planSend({ from: "cli", to: "worker", body: "hello", id: "msg-2" });
    expect(plan.id).toBe("msg-2");
  });
});

describe("send under DRY_RUN", () => {
  it("refuses before writing a row or an audit event", () => {
    process.env[DRY_RUN_ENV] = "1";
    const db = new DatabaseCtor(":memory:");
    ensureMailboxSchema(db);
    const log = vi.fn();
    const mailbox = new Mailbox({ db, log });

    expect(() =>
      mailbox.send({ from: "cli", to: "worker", body: "hello", id: "msg-3" }),
    ).toThrow(DryRunRefusalError);

    const row = db.prepare("SELECT COUNT(*) AS total FROM agent_mail").get() as { total: number };
    expect(row.total).toBe(0);
    expect(log).not.toHaveBeenCalled();
  });
});

describe("dirgha agent send --dry-run", () => {
  it("prints the plan without creating the mailbox database", async () => {
    const dbFile = join(homedir(), ".dirgha", "dirgha.db");
    let out = "";
    const spy = vi.spyOn(process.stdout, "write").mockImplementation((chunk: unknown): boolean => {
      out += typeof chunk === "string" ? chunk : String(chunk);
      return true;
    });
    try {
      const code = await runAgent(
        ["send", "worker", "hello", "--from", "cli", "--id", "cli-1", "--dry-run", "--json"],
        { cwd: process.cwd() },
      );
      expect(code).toBe(0);
    } finally {
      spy.mockRestore();
    }
    const plan = JSON.parse(out) as { dryRun: boolean; id: string; action: string };
    expect(plan).toMatchObject({ dryRun: true, id: "cli-1", action: "mailbox.send" });
    expect(existsSync(dbFile)).toBe(false);
  });
});
