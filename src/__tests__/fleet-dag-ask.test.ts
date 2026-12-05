/**
 * fleet dag `ask:` steps (dirgha-M14).
 *
 * An ask step is a real round-trip through the durable mailbox: the DAG sends
 * a question, a second session replies, and the reply becomes the next step's
 * context. A timeout must be a named failure, not an empty answer.
 */

import { describe, test, expect } from "vitest";
import { createRequire } from "node:module";
import {
  Mailbox,
  ensureMailboxSchema,
} from "../state/mailbox.js";
import {
  DagStepParseError,
  parseDagStep,
  runDag,
} from "../fleet/dag.js";

const DatabaseCtor = createRequire(import.meta.url)("better-sqlite3") as new (
  path: string,
) => import("better-sqlite3").Database;

function memoryMailbox(): Mailbox {
  const db = new DatabaseCtor(":memory:");
  ensureMailboxSchema(db);
  return new Mailbox({ db, log: () => {} });
}

describe("fleet dag step parsing", () => {
  test("ask:<session>:\"<question>\" is the only structured form", () => {
    expect(parseDagStep('ask:builder:"what changed?"')).toEqual({
      kind: "ask",
      session: "builder",
      question: "what changed?",
    });
    expect(parseDagStep("step: implement it")).toEqual({
      kind: "agent",
      goal: "implement it",
    });
    expect(parseDagStep("implement it")).toEqual({
      kind: "agent",
      goal: "implement it",
    });
  });

  test("a malformed ask step is refused, not run as a prompt", () => {
    expect(() => parseDagStep("ask:builder:unquoted")).toThrow(
      DagStepParseError,
    );
  });
});

describe("fleet dag ask", () => {
  test("sends the question, waits for one reply and continues with it", async () => {
    const box = memoryMailbox();
    const question = 'what is 6*7?';

    // The other session: receive the question, answer the DAG.
    const responder = (async () => {
      const received = await box.wait("builder", {
        timeoutMs: 5_000,
        pollMs: 10,
      });
      expect(received?.body).toBe(question);
      box.send({ from: "builder", to: "dag-1", body: "42", id: "reply-1" });
    })();

    const result = await runDag({
      steps: [{ kind: "ask", session: "builder", question }],
      cwd: process.cwd(),
      sessionId: "dag-1",
      mailbox: box,
      askTimeoutMs: 5_000,
      pollMs: 10,
    });
    await responder;

    expect(result.success).toBe(true);
    expect(result.steps).toHaveLength(1);
    expect(result.steps[0]!.kind).toBe("ask");
    expect(result.steps[0]!.session).toBe("builder");
    expect(result.steps[0]!.stopReason).toBe("ask_reply");
    expect(result.steps[0]!.output).toContain("42");
    expect(box.sent("dag-1")[0]!.body).toBe(question);
  });

  test("a timeout is a named failure and stops the chain", async () => {
    const box = memoryMailbox();
    const result = await runDag({
      steps: [
        { kind: "ask", session: "builder", question: "anyone there?" },
        { kind: "agent", goal: "must not run" },
      ],
      cwd: process.cwd(),
      sessionId: "dag-2",
      mailbox: box,
      askTimeoutMs: 100,
      pollMs: 10,
    });

    expect(result.success).toBe(false);
    expect(result.steps).toHaveLength(1);
    expect(result.failure?.code).toBe("DAG-ASK-TIMEOUT");
    expect(result.steps[0]!.stopReason).toBe("ask_timeout");
    expect(result.steps[0]!.output).toBe("");
    // The question is durable: a late reply is still readable.
    expect(box.pending("builder")).toBe(1);
  });

  test("an ask step without a mailbox is refused by name", async () => {
    const result = await runDag({
      steps: [{ kind: "ask", session: "builder", question: "hello?" }],
      cwd: process.cwd(),
      sessionId: "dag-3",
    });

    expect(result.success).toBe(false);
    expect(result.failure?.code).toBe("DAG-ASK-NO-MAILBOX");
  });
});
