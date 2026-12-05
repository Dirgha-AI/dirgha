/**
 * Inter-session mailbox (dirgha-M14).
 *
 * The store tests use an in-memory database so a failure cannot touch
 * ~/.dirgha; the CLI tests use the real store through the hermetic HOME the
 * offline setup installs, which is the path a running session uses.
 *
 * The "no socket" assertion spies on `net.Socket#connect` and `fetch` at
 * runtime and scans the bus sources for any network import or `.listen(`
 * call. Anything less is trust, not evidence.
 */

import { describe, test, expect, vi } from "vitest";
import { createRequire } from "node:module";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import * as net from "node:net";
import {
  Mailbox,
  MailboxError,
  ensureMailboxSchema,
  MAILBOX_DUPLICATE_CODE,
  MAILBOX_FULL_CODE,
  MAILBOX_NOT_YOURS_CODE,
} from "../state/mailbox.js";
import { runAgent } from "../cli/subcommands/agent.js";

const DatabaseCtor = createRequire(import.meta.url)("better-sqlite3") as new (
  path: string,
) => import("better-sqlite3").Database;

function memoryMailbox(options: {
  maxBacklog?: number;
} = {}): Mailbox {
  const db = new DatabaseCtor(":memory:");
  ensureMailboxSchema(db);
  return new Mailbox({ db, log: () => {}, ...options });
}

async function runCli(argv: string[]): Promise<{
  code: number;
  out: string;
  err: string;
}> {
  let out = "";
  let err = "";
  const outSpy = vi
    .spyOn(process.stdout, "write")
    .mockImplementation((chunk: unknown): boolean => {
      out += typeof chunk === "string" ? chunk : String(chunk);
      return true;
    });
  const errSpy = vi
    .spyOn(process.stderr, "write")
    .mockImplementation((chunk: unknown): boolean => {
      err += typeof chunk === "string" ? chunk : String(chunk);
      return true;
    });
  try {
    const code = await runAgent(argv, { cwd: process.cwd() });
    return { code, out, err };
  } finally {
    outSpy.mockRestore();
    errSpy.mockRestore();
  }
}

function captureMailboxError(work: () => unknown): MailboxError {
  try {
    work();
  } catch (error) {
    if (error instanceof MailboxError) return error;
    throw error;
  }
  throw new Error("expected a MailboxError");
}

describe("mailbox store", () => {
  test("send / inbox / read round-trip", () => {
    const box = memoryMailbox();
    const sent = box.send({ from: "alpha", to: "beta", body: "hello", id: "m1" });

    expect(sent.id).toBe("m1");
    expect(sent.deliveredAt).toBeNull();
    expect(sent.readAt).toBeNull();
    expect(sent.attempt).toBe(0);
    expect(box.pending("beta")).toBe(1);

    const inbox = box.inbox("beta");
    expect(inbox.map((m) => m.id)).toEqual(["m1"]);
    expect(inbox[0]!.body).toBe("hello");

    const read = box.read("m1", "beta");
    expect(read.body).toBe("hello");
    expect(read.readAt).not.toBeNull();
    expect(read.deliveredAt).not.toBeNull();
    expect(read.attempt).toBe(1);
    expect(box.pending("beta")).toBe(0);
    expect(box.inbox("beta")).toEqual([]);
    expect(box.inbox("beta", { includeDelivered: true })).toHaveLength(1);
  });

  test("a duplicate send is refused, not duplicated", () => {
    const box = memoryMailbox();
    box.send({ from: "alpha", to: "beta", body: "one", id: "dup" });

    const refused = captureMailboxError(() =>
      box.send({ from: "alpha", to: "beta", body: "two", id: "dup" }),
    );
    expect(refused.code).toBe(MAILBOX_DUPLICATE_CODE);
    expect(box.inbox("beta", { includeDelivered: true })).toHaveLength(1);
    expect(box.inbox("beta", { includeDelivered: true })[0]!.body).toBe("one");
  });

  test("a claim is single-use, so a retry never delivers twice", () => {
    const box = memoryMailbox();
    box.send({ from: "alpha", to: "beta", body: "once", id: "c1" });

    const first = box.claim("beta");
    expect(first?.id).toBe("c1");
    expect(first?.attempt).toBe(1);
    expect(box.claim("beta")).toBeNull();
    expect(box.pending("beta")).toBe(0);
  });

  test("only the recipient may read a body", () => {
    const box = memoryMailbox();
    box.send({ from: "alpha", to: "beta", body: "secret", id: "n1" });

    const refused = captureMailboxError(() => box.read("n1", "mallory"));
    expect(refused.code).toBe(MAILBOX_NOT_YOURS_CODE);
    expect(refused.message).not.toContain("secret");
  });

  test("a full backlog refuses new mail instead of evicting it", () => {
    const box = memoryMailbox({ maxBacklog: 1 });
    box.send({ from: "alpha", to: "beta", body: "first", id: "f1" });

    const refused = captureMailboxError(() =>
      box.send({ from: "alpha", to: "beta", body: "second", id: "f2" }),
    );
    expect(refused.code).toBe(MAILBOX_FULL_CODE);
    expect(box.inbox("beta").map((m) => m.id)).toEqual(["f1"]);
  });
});

describe("dirgha agent CLI", () => {
  test("send / inbox / read round-trip over the real store", async () => {
    const from = `s-${randomUUID()}`;
    const to = `s-${randomUUID()}`;
    const id = `m-${randomUUID()}`;

    const sent = await runCli([
      "send",
      to,
      "hello from the factory",
      "--from",
      from,
      "--id",
      id,
      "--json",
    ]);
    expect(sent.code).toBe(0);
    expect(JSON.parse(sent.out).id).toBe(id);

    const inbox = await runCli(["inbox", "--session", to]);
    expect(inbox.code).toBe(0);
    expect(inbox.out).toContain(id);

    const read = await runCli(["read", id, "--session", to]);
    expect(read.code).toBe(0);
    expect(read.out.trim()).toBe("hello from the factory");

    const delivered = await runCli(["inbox", "--session", to, "--all", "--json"]);
    expect(JSON.parse(delivered.out).messages[0].readAt).not.toBeNull();
  });

  test("a duplicate CLI send exits non-zero and stores one row", async () => {
    const from = `s-${randomUUID()}`;
    const to = `s-${randomUUID()}`;
    const id = `dup-${randomUUID()}`;

    expect((await runCli(["send", to, "one", "--from", from, "--id", id])).code).toBe(0);
    const second = await runCli(["send", to, "two", "--from", from, "--id", id]);
    expect(second.code).toBe(1);
    expect(second.err).toContain(MAILBOX_DUPLICATE_CODE);

    const all = await runCli(["inbox", "--session", to, "--all", "--json"]);
    const rows = JSON.parse(all.out).messages.filter(
      (m: { id: string }) => m.id === id,
    );
    expect(rows).toHaveLength(1);
    expect(rows[0].body).toBe("one");
  });

  test("a dead recipient's mail survives and is delivered exactly once on resume", async () => {
    const ghost = `s-${randomUUID()}`;
    const id = `g-${randomUUID()}`;
    await runCli(["send", ghost, "wake up", "--from", "cli", "--id", id]);

    const listed = await runCli(["inbox", "--session", ghost]);
    expect(listed.out).toContain(id);

    const resumed = await runCli(["inbox", "--session", ghost, "--wait", "2"]);
    expect(resumed.code).toBe(0);
    expect(resumed.out.trim()).toBe("wake up");

    const again = await runCli(["inbox", "--session", ghost, "--wait", "0"]);
    expect(again.code).toBe(2);
    expect(again.err).toContain("MAILBOX-TIMEOUT");
  });

  test("--wait exits 2 when the bounded deadline expires", async () => {
    const empty = `s-${randomUUID()}`;
    const startedAt = Date.now();
    const result = await runCli(["inbox", "--session", empty, "--wait", "1"]);

    expect(result.code).toBe(2);
    expect(result.err).toContain("MAILBOX-TIMEOUT");
    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(900);
  });

  test("the message body never reaches the log sink", async () => {
    const to = `s-${randomUUID()}`;
    const id = `log-${randomUUID()}`;
    const body = `TOP-SECRET-${randomUUID()}`;

    expect(
      (await runCli(["send", to, body, "--from", "cli", "--id", id])).code,
    ).toBe(0);
    expect((await runCli(["read", id, "--session", to])).code).toBe(0);

    const sink = join(homedir(), ".dirgha", "audit", "events.jsonl");
    expect(existsSync(sink)).toBe(true);
    const log = readFileSync(sink, "utf8");
    expect(log).not.toContain(body);
    expect(log).toContain("agent-mail.sent");
    expect(log).toContain(id);
  });

  test("send, inbox and read open no network socket", async () => {
    const to = `s-${randomUUID()}`;
    const id = `net-${randomUUID()}`;

    // Runtime evidence: every TCP attempt funnels through Socket#connect, and
    // every HTTP client in this repo goes through `fetch`. (Spying on the ESM
    // `node:http` namespace itself is not configurable, so the module source
    // scan below covers the import side.)
    const connect = vi.spyOn(net.Socket.prototype, "connect");
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    let socketsOpened = -1;
    try {
      expect(
        (await runCli(["send", to, "over the wire?", "--from", "cli", "--id", id]))
          .code,
      ).toBe(0);
      expect((await runCli(["inbox", "--session", to])).code).toBe(0);
      expect((await runCli(["read", id, "--session", to])).code).toBe(0);
      socketsOpened = connect.mock.calls.length;
    } finally {
      connect.mockRestore();
      vi.unstubAllGlobals();
    }

    expect(socketsOpened).toBe(0);
    expect(fetchMock).not.toHaveBeenCalled();

    // Static evidence: the bus never imports a network module and never listens.
    const here = dirname(fileURLToPath(import.meta.url));
    const sources = [
      "../state/mailbox.ts",
      "../state/mailbox-schema.ts",
      "../cli/subcommands/agent.ts",
    ].map((file) => readFileSync(join(here, file), "utf8"));
    for (const source of sources) {
      expect(source).not.toMatch(/from "node:(http|https|net|tls|dgram)"/);
      expect(source).not.toMatch(/\.listen\s*\(/);
      expect(source).not.toMatch(/\bfetch\s*\(/);
    }
  });
});
