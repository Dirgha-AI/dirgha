/**
 * Agent Card + task lifecycle over the mailbox (dirgha-M19).
 *
 * Store tests run on in-memory databases; CLI tests run over the real store
 * under the hermetic HOME, like the M14 suite. The fake peer at the bottom is
 * test-only: an A2A-shaped counterparty that speaks the card/task vocabulary
 * over the same local calls, used to prove the shape another vendor's agent
 * would use — without claiming A2A wire certification.
 */

import { describe, test, expect, vi } from "vitest";
import { createRequire } from "node:module";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir, homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import * as net from "node:net";
import { randomUUID } from "node:crypto";
import {
  AgentTaskStore,
  AgentTaskError,
  agentCardDigest,
  agentSkillsFromRegistry,
  buildAgentCard,
  canTransition,
  ensureAgentTaskSchema,
  taskDigest,
  validateAgentCard,
  verifyTaskBundle,
  type AgentCard,
  type AgentTaskLogEvent,
} from "../state/agent-tasks.js";
import { Mailbox, ensureMailboxSchema } from "../state/mailbox.js";
import { builtInTools } from "../tools/index.js";
import { generateEd25519Keypair } from "../safety/lokahi-crypto.js";
import { runAgent } from "../cli/subcommands/agent.js";

const DatabaseCtor = createRequire(import.meta.url)("better-sqlite3") as new (
  path: string,
) => import("better-sqlite3").Database;

const require_ = createRequire(import.meta.url);
const pkg = require_("../../package.json") as { version?: string };
const KNOWN_SKILLS = new Set(builtInTools.map((tool) => tool.name));

function memoryWorld(options: { now?: () => number; privateKey?: string } = {}) {
  const db = new DatabaseCtor(":memory:");
  ensureMailboxSchema(db);
  ensureAgentTaskSchema(db);
  const now = options.now ?? (() => 1_700_000_000_000);
  const events: AgentTaskLogEvent[] = [];
  const mailbox = new Mailbox({ db, now, log: () => {} });
  const store = new AgentTaskStore({
    db,
    mailbox,
    now,
    log: (event) => events.push(event),
    ...(options.privateKey ? { signingPrivateKeyPem: options.privateKey } : {}),
  });
  return { db, mailbox, store, events };
}

function registryCard(sessionId = "dirgha-host"): AgentCard {
  return buildAgentCard({
    sessionId,
    version: pkg.version ?? "0.0.0-dev",
    skills: agentSkillsFromRegistry(builtInTools),
  });
}

function captureTaskError(work: () => unknown): AgentTaskError {
  try {
    work();
  } catch (error) {
    if (error instanceof AgentTaskError) return error;
    throw error;
  }
  throw new Error("expected an AgentTaskError");
}

async function runCli(argv: string[]): Promise<{ code: number; out: string; err: string }> {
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

/* ------------------------------ Agent Card ------------------------------ */

describe("agent card", () => {
  test("validates, and every skill maps to a registered capability", () => {
    const card = registryCard();
    expect(validateAgentCard(card, KNOWN_SKILLS)).toEqual([]);
    expect(card.version).toBe(pkg.version);
    expect(card.capabilities).toEqual({ streaming: false, pushNotifications: false });
    expect(card.supportedInterfaces).toEqual([
      { transport: "dirgha-local-mailbox", url: "local://mailbox/dirgha-host" },
    ]);
    expect(card.coordinatorSessionId).toBe("dirgha-host");

    const advertised = new Set(card.skills.map((skill) => skill.id));
    for (const id of advertised) expect(KNOWN_SKILLS.has(id)).toBe(true);
    expect(advertised.size).toBe(KNOWN_SKILLS.size);
    expect([...advertised].sort()).toEqual([...KNOWN_SKILLS].sort());
  });

  test("a card advertising an invented skill fails validation", () => {
    const card = registryCard();
    const forged = {
      ...card,
      skills: [
        ...card.skills,
        { id: "invented-skill", name: "Invented", description: "does not exist", tags: [] },
      ],
    };
    const reasons = validateAgentCard(forged, KNOWN_SKILLS);
    expect(reasons.some((r) => r.includes("invented-skill") && r.includes("not a registered"))).toBe(true);
  });

  test("a card claiming streaming or an HTTP interface fails validation", () => {
    const card = registryCard();
    expect(
      validateAgentCard({ ...card, capabilities: { streaming: true, pushNotifications: false } }),
    ).toContain("capabilities.streaming must be false: no streaming endpoint is implemented");
    const httpCard = {
      ...card,
      supportedInterfaces: [{ transport: "JSONRPC", url: "https://example.invalid/a2a" }],
    };
    const reasons = validateAgentCard(httpCard);
    expect(reasons.some((r) => r.includes("not local"))).toBe(true);
    expect(reasons.some((r) => r.includes("dirgha-local-mailbox"))).toBe(true);
  });

  test("digests are deterministic across reruns", () => {
    expect(agentCardDigest(registryCard())).toBe(agentCardDigest(registryCard()));
  });
});

/* ------------------------------ lifecycle ------------------------------- */

describe("task lifecycle", () => {
  test("happy path: create -> working -> input-required -> completed", () => {
    const { store, mailbox } = memoryWorld();
    const created = store.create({
      from: "peer",
      to: "dirgha-host",
      body: "please review the patch",
      id: "task-1",
    });
    expect(created.task.state).toBe("submitted");
    expect(created.task.attempt).toBe(1);
    expect(mailbox.pending("dirgha-host")).toBe(1);

    expect(store.start("task-1", "dirgha-host").task.state).toBe("working");
    const asked = store.askInput("task-1", {
      actor: "dirgha-host",
      message: "which file should I review?",
    });
    expect(asked.task.state).toBe("input-required");
    const question = mailbox.claim("peer");
    expect(question?.body).toBe("which file should I review?");

    store.recordReply("task-1", {
      from: "peer",
      to: "dirgha-host",
      body: "src/state/mailbox.ts",
    });
    const done = store.complete("task-1", "dirgha-host");
    expect(done.task.state).toBe("completed");
    expect(done.history.map((h) => h.toState)).toEqual([
      "submitted",
      "working",
      "input-required",
      "completed",
    ]);
    expect(store.verifyReceipts("task-1")).toMatchObject({ valid: true, entries: 4 });
  });

  test("every illegal transition is refused by name and changes nothing", () => {
    const { store } = memoryWorld();
    store.create({ from: "a", to: "b", body: "x", id: "t-submitted" });

    for (const to of ["completed", "input-required", "canceled"] as const) {
      const error = captureTaskError(() => store.transition("t-submitted", to, { actor: "b" }));
      expect(error.code).toBe("AGENT-TASK-ILLEGAL-TRANSITION");
      expect(error.message).toContain(`submitted -> ${to}`);
    }
    expect(store.get("t-submitted").task.state).toBe("submitted");

    store.start("t-submitted", "b");
    const self = captureTaskError(() =>
      store.transition("t-submitted", "working", { actor: "b" }),
    );
    expect(self.message).toContain("working -> working");

    const canceled = store.cancel("t-submitted", "b");
    expect(canceled.task.state).toBe("canceled");
    const afterCancel = captureTaskError(() => store.start("t-submitted", "b"));
    expect(afterCancel.message).toContain("canceled -> working");
  });

  test("cancel is allowed from working only", () => {
    const { store } = memoryWorld();
    store.create({ from: "a", to: "b", body: "x", id: "t-cancel" });
    store.start("t-cancel", "b");
    store.askInput("t-cancel", { actor: "b" });
    expect(canTransition("input-required", "canceled")).toBe(false);
    const error = captureTaskError(() => store.cancel("t-cancel", "a"));
    expect(error.message).toContain("input-required -> canceled");
    expect(store.get("t-cancel").task.state).toBe("input-required");
  });

  test("expiry fails the task as expired and keeps its messages", () => {
    let t = 1_000_000;
    const { store, mailbox } = memoryWorld({ now: () => t });
    store.create({ from: "a", to: "b", body: "do not lose me", id: "t-exp", waitSeconds: 5 });
    store.start("t-exp", "b");

    t += 5_000;
    const view = store.get("t-exp");
    expect(view.task.state).toBe("failed");
    expect(view.history[view.history.length - 1]).toMatchObject({
      toState: "failed",
      actor: "system",
      reason: "expired",
    });
    // The request message is still in the recipient's inbox, body intact.
    const inbox = mailbox.inbox("b", { includeDelivered: true });
    expect(inbox.map((m) => m.body)).toContain("do not lose me");
    expect(() => store.complete("t-exp", "b")).toThrow(/failed -> completed/);
  });

  test("receipts carry no message body, and neither does the log sink", () => {
    const { store, events } = memoryWorld();
    const secret = `TOP-SECRET-${randomUUID()}`;
    store.create({ from: "a", to: "b", body: secret, id: "t-secret" });
    store.start("t-secret", "b");
    store.askInput("t-secret", { actor: "b", message: secret });
    expect(JSON.stringify(store.get("t-secret").receipts)).not.toContain(secret);
    expect(JSON.stringify(events)).not.toContain(secret);
  });
});

/* ------------------------------ export/import --------------------------- */

describe("task bundles", () => {
  function completedWorld() {
    const keys = generateEd25519Keypair();
    const worldA = memoryWorld({ privateKey: keys.privateKeyPem });
    worldA.store.create({
      from: "peer",
      to: "dirgha-host",
      body: "bundle me",
      id: "t-bundle",
      skillId: "fs_read",
    });
    worldA.store.start("t-bundle", "dirgha-host");
    worldA.store.complete("t-bundle", "dirgha-host");
    const bundle = worldA.store.exportBundle("t-bundle", registryCard());
    return { keys, worldA, bundle };
  }

  test("export -> tamper -> import is refused and writes nothing", () => {
    const { bundle } = completedWorld();
    const tampered = JSON.parse(JSON.stringify(bundle)) as typeof bundle;
    tampered.messages[0]!.body = "forged body";

    const worldB = memoryWorld();
    const error = captureTaskError(() =>
      worldB.store.importBundle(tampered, { knownSkillIds: KNOWN_SKILLS }),
    );
    expect(error.code).toBe("AGENT-BUNDLE-TAMPERED");

    const counts = worldB.db
      .prepare(
        `SELECT (SELECT COUNT(*) FROM agent_tasks) AS tasks,
                (SELECT COUNT(*) FROM agent_mail) AS mail,
                (SELECT COUNT(*) FROM agent_task_receipts) AS receipts`,
      )
      .get() as { tasks: number; mail: number; receipts: number };
    expect(counts).toEqual({ tasks: 0, mail: 0, receipts: 0 });

    // A signature flip is tampering too.
    const badSig = JSON.parse(JSON.stringify(bundle)) as typeof bundle;
    badSig.signature = `ed25519:${Buffer.from("x".repeat(64)).toString("base64")}`;
    expect(verifyTaskBundle(badSig, KNOWN_SKILLS).code).toBe("AGENT-BUNDLE-TAMPERED");
  });

  test("export -> clean import into a fresh DB reproduces task, history, receipts", () => {
    const { keys, worldA, bundle } = completedWorld();
    expect(verifyTaskBundle(bundle, KNOWN_SKILLS)).toMatchObject({ valid: true });

    const worldB = memoryWorld({ privateKey: keys.privateKeyPem });
    const imported = worldB.store.importBundle(bundle, { knownSkillIds: KNOWN_SKILLS });
    const original = worldA.store.get("t-bundle");

    expect(taskDigest(imported)).toBe(taskDigest(original));
    expect(imported.history).toEqual(original.history);
    expect(imported.messages.map((m) => m.body)).toEqual(["bundle me"]);
    expect(worldB.store.verifyReceipts("t-bundle")).toMatchObject({ valid: true, entries: 3 });

    const reExported = worldB.store.exportBundle("t-bundle", registryCard());
    expect(verifyTaskBundle(reExported, KNOWN_SKILLS).valid).toBe(true);
    expect(reExported.receipts).toEqual(bundle.receipts);
  });

  test("digests are deterministic for identical task histories", () => {
    const build = () => {
      const world = memoryWorld();
      world.store.create({ from: "a", to: "b", body: "same", id: "t-det" });
      world.store.start("t-det", "b");
      return taskDigest(world.store.get("t-det"));
    };
    expect(build()).toBe(build());
  });
});

/* --------------------------------- CLI ---------------------------------- */

describe("dirgha agent card/task CLI", () => {
  test("card emits valid JSON and --file writes the same card", async () => {
    const dir = mkdtempSync(join(tmpdir(), "dirgha-a2a-card-"));
    try {
      const session = `s-${randomUUID()}`;
      const file = join(dir, "card.json");
      const written = await runCli(["card", "--session", session, "--file", file]);
      expect(written.code).toBe(0);

      const fromFile = JSON.parse(readFileSync(file, "utf8")) as AgentCard;
      expect(validateAgentCard(fromFile, KNOWN_SKILLS)).toEqual([]);
      expect(fromFile.coordinatorSessionId).toBe(session);
      expect(fromFile.version).toBe(pkg.version);

      const emitted = await runCli(["card", "--session", session]);
      expect(emitted.code).toBe(0);
      expect(JSON.parse(emitted.out)).toEqual(fromFile);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("task lifecycle over the CLI, with an illegal move refused by name", async () => {
    const from = `s-${randomUUID()}`;
    const to = `s-${randomUUID()}`;
    const id = `task-${randomUUID()}`;

    const created = await runCli([
      "task", "create", to, "please help", "--from", from, "--id", id, "--json",
    ]);
    expect(created.code).toBe(0);
    expect(JSON.parse(created.out).task.state).toBe("submitted");

    const illegal = await runCli(["task", "complete", id, "--json"]);
    expect(illegal.code).toBe(1);
    expect(illegal.err).toContain("AGENT-TASK-ILLEGAL-TRANSITION");
    expect(illegal.err).toContain("submitted -> completed");

    expect((await runCli(["task", "working", id, "--actor", to])).code).toBe(0);
    expect(
      (await runCli(["task", "input-required", id, "--actor", to, "--message", "which file?"])).code,
    ).toBe(0);
    expect((await runCli(["task", "complete", id, "--actor", to])).code).toBe(0);

    const shown = await runCli(["task", "show", id, "--json"]);
    expect(shown.code).toBe(0);
    const view = JSON.parse(shown.out) as { task: { state: string }; receipts: unknown[] };
    expect(view.task.state).toBe("completed");
    expect(view.receipts).toHaveLength(4);
  });

  test("an expired CLI task shows failed/expired and its mail remains", async () => {
    const to = `s-${randomUUID()}`;
    const id = `task-${randomUUID()}`;
    expect(
      (await runCli(["task", "create", to, "keep me", "--id", id, "--wait", "0"])).code,
    ).toBe(0);
    const shown = await runCli(["task", "show", id, "--json"]);
    const view = JSON.parse(shown.out) as {
      task: { state: string };
      history: Array<{ reason: string }>;
    };
    expect(view.task.state).toBe("failed");
    expect(view.history[view.history.length - 1]!.reason).toBe("expired");

    const inbox = await runCli(["inbox", "--session", to, "--all", "--json"]);
    const messages = (JSON.parse(inbox.out) as { messages: Array<{ body: string }> }).messages;
    expect(messages.map((m) => m.body)).toContain("keep me");
  });

  test("task list (dirgha-M20) json lists a session's tasks in their current states", async () => {
    const from = `s-${randomUUID()}`;
    const to = `s-${randomUUID()}`;
    const submittedId = `task-${randomUUID()}`;
    const workingId = `task-${randomUUID()}`;
    const completedId = `task-${randomUUID()}`;

    expect(
      (await runCli([
        "task", "create", to, "first", "--from", from, "--id", submittedId, "--wait", "3600", "--json",
      ])).code,
    ).toBe(0);
    expect(
      (await runCli(["task", "create", to, "second", "--from", from, "--id", workingId])).code,
    ).toBe(0);
    expect(
      (await runCli(["task", "working", workingId, "--actor", to])).code,
    ).toBe(0);
    expect(
      (await runCli(["task", "create", to, "third", "--from", from, "--id", completedId])).code,
    ).toBe(0);
    expect((await runCli(["task", "working", completedId, "--actor", to])).code).toBe(0);
    expect((await runCli(["task", "complete", completedId, "--actor", to])).code).toBe(0);

    const listed = await runCli(["task", "list", "--session", to, "--json"]);
    expect(listed.code).toBe(0);
    const payload = JSON.parse(listed.out) as {
      session: string;
      tasks: Array<{
        id: string;
        state: string;
        fromSession: string;
        toSession: string;
        expiresAt: number | null;
      }>;
    };
    expect(payload.session).toBe(to);
    const byId = new Map(payload.tasks.map((task) => [task.id, task]));
    expect(byId.get(submittedId)?.state).toBe("submitted");
    expect(typeof byId.get(submittedId)?.expiresAt).toBe("number");
    expect(byId.get(workingId)?.state).toBe("working");
    expect(byId.get(workingId)?.expiresAt).toBeNull();
    expect(byId.get(completedId)?.state).toBe("completed");
    expect(byId.get(workingId)?.fromSession).toBe(from);

    // The sender sees the same tasks (listForSession is to-OR-from),
    // and the positional form works too.
    const fromListed = await runCli(["task", "list", from, "--json"]);
    expect(fromListed.code).toBe(0);
    expect(
      (JSON.parse(fromListed.out) as { tasks: unknown[] }).tasks,
    ).toHaveLength(3);

    const text = await runCli(["task", "list", "--session", to]);
    expect(text.code).toBe(0);
    expect(text.out).toContain(`task=${submittedId} state=submitted`);

    const empty = await runCli([
      "task", "list", "--session", `s-${randomUUID()}`, "--json",
    ]);
    expect(empty.code).toBe(0);
    expect((JSON.parse(empty.out) as { tasks: unknown[] }).tasks).toEqual([]);

    const bad = await runCli(["task", "list", "--session", "bad session!", "--json"]);
    expect(bad.code).toBe(1);
    expect(bad.err).toContain("AGENT-TASK-BAD-REQUEST");
  });

  test("export-task writes a signed bundle; a tampered file imports nothing", async () => {
    const dir = mkdtempSync(join(tmpdir(), "dirgha-a2a-bundle-"));
    try {
      const to = `s-${randomUUID()}`;
      const id = `task-${randomUUID()}`;
      expect((await runCli(["task", "create", to, "export me", "--id", id])).code).toBe(0);
      expect((await runCli(["task", "working", id, "--actor", to])).code).toBe(0);

      const file = join(dir, "bundle.json");
      expect((await runCli(["export-task", id, "--file", file])).code).toBe(0);
      const bundle = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
      expect(bundle.schema).toBe("dirgha.agent-task-bundle.v1");
      expect(String(bundle.signature)).toMatch(/^ed25519:/);
      expect(verifyTaskBundle(bundle, KNOWN_SKILLS).valid).toBe(true);

      const tampered = JSON.parse(JSON.stringify(bundle)) as {
        task: { state: string };
      };
      tampered.task.state = "completed";
      const tamperedPath = join(dir, "tampered.json");
      writeFileSync(tamperedPath, JSON.stringify(tampered), "utf8");
      const refused = await runCli(["import-task", tamperedPath]);
      expect(refused.code).toBe(1);
      expect(refused.err).toMatch(/AGENT-BUNDLE-(INVALID|TAMPERED)/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("card and task commands open no network socket", async () => {
    const to = `s-${randomUUID()}`;
    const id = `task-${randomUUID()}`;
    const connect = vi.spyOn(net.Socket.prototype, "connect");
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    let socketsOpened = -1;
    try {
      expect((await runCli(["card", "--session", to])).code).toBe(0);
      expect((await runCli(["task", "create", to, "hello", "--id", id])).code).toBe(0);
      expect((await runCli(["task", "show", id, "--json"])).code).toBe(0);
      expect((await runCli(["export-task", id])).code).toBe(0);
      socketsOpened = connect.mock.calls.length;
    } finally {
      connect.mockRestore();
      vi.unstubAllGlobals();
    }
    expect(socketsOpened).toBe(0);
    expect(fetchMock).not.toHaveBeenCalled();

    const here = dirname(fileURLToPath(import.meta.url));
    const sources = [
      "../state/agent-tasks.ts",
      "../state/agent-task-schema.ts",
      "../cli/subcommands/agent.ts",
    ].map((file) => readFileSync(join(here, file), "utf8"));
    for (const source of sources) {
      expect(source).not.toMatch(/from "node:(http|https|net|tls|dgram)"/);
      expect(source).not.toMatch(/\.listen\s*\(/);
      expect(source).not.toMatch(/\bfetch\s*\(/);
    }
  });

  test("a task request body never reaches the audit sink", async () => {
    const to = `s-${randomUUID()}`;
    const id = `task-${randomUUID()}`;
    const secret = `TASK-SECRET-${randomUUID()}`;
    expect((await runCli(["task", "create", to, secret, "--id", id])).code).toBe(0);
    expect((await runCli(["task", "working", id, "--actor", to])).code).toBe(0);

    const sink = join(homedir(), ".dirgha", "audit", "events.jsonl");
    expect(existsSync(sink)).toBe(true);
    const log = readFileSync(sink, "utf8");
    expect(log).not.toContain(secret);
    expect(log).toContain("agent-task.created");
  });
});

/* ------------------------------- fake peer ------------------------------ */

/**
 * Test-only fake peer: a counterparty speaking card + task vocabulary over
 * local calls. It is deliberately labelled fake — it proves the shape, not
 * wire compatibility with any vendor's A2A server.
 */
class FakePeer {
  constructor(
    readonly sessionId: string,
    private readonly mailbox: Mailbox,
    private readonly store: AgentTaskStore,
  ) {}

  acceptCard(card: AgentCard): string {
    expect(validateAgentCard(card, KNOWN_SKILLS)).toEqual([]);
    return agentCardDigest(card);
  }

  createTask(hostSession: string, message: string, id: string) {
    return this.store.create({ from: this.sessionId, to: hostSession, body: message, id });
  }

  readQuestion(): string {
    const message = this.mailbox.claim(this.sessionId);
    if (!message) throw new Error("fake peer expected a question");
    return message.body;
  }

  answer(taskId: string, hostSession: string, answer: string) {
    return this.store.recordReply(taskId, {
      from: this.sessionId,
      to: hostSession,
      body: answer,
    });
  }
}

describe("fake peer round-trip", () => {
  test("consumes a card, creates a task, asks via input-required, completes", () => {
    const { store, mailbox } = memoryWorld();
    const peer = new FakePeer("fake-peer", mailbox, store);
    const hostSession = "dirgha-host";

    const digest = peer.acceptCard(registryCard(hostSession));
    expect(digest).toMatch(/^[0-9a-f]{64}$/);

    const created = peer.createTask(hostSession, "review the patch please", "fake-task-1");
    expect(created.task.state).toBe("submitted");

    // Host side: read the request, start work, ask for input.
    expect(mailbox.claim(hostSession)?.body).toBe("review the patch please");
    store.start("fake-task-1", hostSession);
    store.askInput("fake-task-1", { actor: hostSession, message: "which file?" });

    // Fake peer receives the question over its inbox and replies.
    expect(peer.readQuestion()).toBe("which file?");
    peer.answer("fake-task-1", hostSession, "src/state/agent-tasks.ts");
    expect(mailbox.claim(hostSession)?.body).toBe("src/state/agent-tasks.ts");

    const done = store.complete("fake-task-1", hostSession);
    expect(done.task.state).toBe("completed");
    expect(store.get("fake-task-1").task.state).toBe("completed");
  });
});
