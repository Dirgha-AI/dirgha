/**
 * Transport tests (dirgha-M20): fixture CLI JSON drives the panel's data
 * layer. The runner is a recording fake, so "no shell string anywhere" is
 * proven structurally — the fake only ever sees argv arrays, and the exact
 * arrays (body as one element after `--`) are asserted.
 */

import { describe, expect, it, vi } from "vitest";

import {
  AgentCliExitedError,
  AgentCliMalformedError,
  AgentCliMissingError,
  AgentPanelBadRequestError,
  CliAgentTransport,
  TASK_STATES,
  inboxArgv,
  sendArgv,
  taskCreateArgv,
  taskListArgv,
  taskTransitionArgv,
  type CliRunner,
} from "./agentPanelTransport";

const NOW = 1_700_000_000_000;

function inboxFixture() {
  return {
    session: "cli",
    messages: [
      {
        id: "msg-read",
        fromSession: "ses_a",
        toSession: "cli",
        body: "please review the patch",
        createdAt: NOW,
        deliveredAt: NOW + 1_000,
        readAt: NOW + 2_000,
        attempt: 1,
      },
      {
        id: "msg-new",
        fromSession: "ses_b",
        toSession: "cli",
        body: "second opinion?",
        createdAt: NOW + 3_000,
        deliveredAt: null,
        readAt: null,
        attempt: 0,
      },
    ],
  };
}

function taskRow(state: string, overrides: Record<string, unknown> = {}) {
  return {
    id: `task-${state}`,
    fromSession: "cli",
    toSession: "ses_a",
    skillId: null,
    state,
    attempt: 1,
    createdAt: NOW,
    expiresAt: null,
    updatedAt: NOW,
    ...overrides,
  };
}

function runnerReturning(value: unknown) {
  return vi.fn<CliRunner>(async () => ({
    exitCode: 0,
    stdout: `${JSON.stringify(value)}\n`,
    stderr: "",
  }));
}

describe("argv construction (exact, array-only)", () => {
  it("builds the inbox and task-list argv", () => {
    expect(inboxArgv("cli")).toEqual(["agent", "inbox", "cli", "--all", "--json"]);
    expect(taskListArgv("ses_1")).toEqual([
      "agent",
      "task",
      "list",
      "ses_1",
      "--json",
    ]);
  });

  it("keeps a shell-hostile body as one element after `--`", () => {
    const body = '"; rm -rf ~; $(touch /tmp/pwned) `id` | tee /tmp/x';
    expect(sendArgv({ from: "cli", to: "ses_b", body })).toEqual([
      "agent",
      "send",
      "ses_b",
      "--from",
      "cli",
      "--json",
      "--",
      body,
    ]);
    expect(taskCreateArgv({ from: "cli", to: "ses_b", body })).toEqual([
      "agent",
      "task",
      "create",
      "ses_b",
      "--from",
      "cli",
      "--json",
      "--",
      body,
    ]);
  });

  it("builds transition argv, with the question as one `--message=` token", () => {
    expect(
      taskTransitionArgv({ id: "t1", verb: "working", actor: "cli" }),
    ).toEqual(["agent", "task", "working", "t1", "--actor", "cli", "--json"]);
    expect(
      taskTransitionArgv({
        id: "t1",
        verb: "input-required",
        actor: "ses_a",
        message: "-which file?",
      }),
    ).toEqual([
      "agent",
      "task",
      "input-required",
      "t1",
      "--actor",
      "ses_a",
      "--message=-which file?",
      "--json",
    ]);
  });
});

describe("CliAgentTransport parsing", () => {
  it("parses the inbox fixture and records the exact argv", async () => {
    const run = runnerReturning(inboxFixture());
    const transport = new CliAgentTransport(run);
    const messages = await transport.listInbox("cli");
    expect(messages).toHaveLength(2);
    expect(messages[0]).toMatchObject({
      id: "msg-read",
      fromSession: "ses_a",
      readAt: NOW + 2_000,
    });
    expect(messages[1].deliveredAt).toBeNull();
    expect(run).toHaveBeenCalledWith(["agent", "inbox", "cli", "--all", "--json"]);
  });

  it("parses tasks in every lifecycle state, with expiry", async () => {
    const rows = TASK_STATES.map((state) =>
      taskRow(state, state === "submitted" ? { expiresAt: NOW + 60_000 } : {}),
    );
    const run = runnerReturning({ session: "cli", tasks: rows });
    const transport = new CliAgentTransport(run);
    const tasks = await transport.listTasks("cli");
    expect(tasks.map((task) => task.state)).toEqual([...TASK_STATES]);
    expect(tasks[0].expiresAt).toBe(NOW + 60_000);
    expect(tasks[1].expiresAt).toBeNull();
    expect(run).toHaveBeenCalledWith(["agent", "task", "list", "cli", "--json"]);
  });

  it("parses send and task-create results and sends exact argv", async () => {
    const sendRun = runnerReturning({
      id: "msg-1",
      from: "cli",
      to: "ses_b",
      createdAt: NOW,
      attempt: 0,
    });
    const sent = await new CliAgentTransport(sendRun).sendMessage({
      from: "cli",
      to: "ses_b",
      body: "hello; $(not-a-shell)",
    });
    expect(sent).toMatchObject({ id: "msg-1", to: "ses_b" });
    expect(sendRun).toHaveBeenCalledWith([
      "agent",
      "send",
      "ses_b",
      "--from",
      "cli",
      "--json",
      "--",
      "hello; $(not-a-shell)",
    ]);

    const view = { task: taskRow("submitted") };
    const createRun = runnerReturning(view);
    const created = await new CliAgentTransport(createRun).createTask({
      from: "cli",
      to: "ses_b",
      body: "-starts with a dash",
    });
    expect(created.state).toBe("submitted");
    expect(createRun.mock.calls[0][0]).toContain("-starts with a dash");
  });

  it("parses a transition result from its TaskView", async () => {
    const run = runnerReturning({ task: taskRow("working") });
    const updated = await new CliAgentTransport(run).taskTransition({
      id: "task-working",
      verb: "working",
      actor: "ses_a",
    });
    expect(updated.state).toBe("working");
  });
});

describe("truthful failures (never a fake empty list)", () => {
  it("maps a missing binary to AgentCliMissingError", async () => {
    const enoent = Object.assign(new Error("spawn dirgha ENOENT"), {
      code: "ENOENT",
    });
    const transport = new CliAgentTransport(async () => {
      throw enoent;
    });
    await expect(transport.listInbox("cli")).rejects.toBeInstanceOf(
      AgentCliMissingError,
    );

    const bridgeShape = Object.assign(new Error("not found"), {
      code: "AGENT_CLI_NOT_FOUND",
    });
    const transport2 = new CliAgentTransport(async () => {
      throw bridgeShape;
    });
    await expect(transport2.listTasks("cli")).rejects.toBeInstanceOf(
      AgentCliMissingError,
    );
  });

  it("quotes the parse failure for malformed JSON and malformed shapes", async () => {
    const notJson = new CliAgentTransport(async () => ({
      exitCode: 0,
      stdout: "this is not json",
      stderr: "",
    }));
    const malformed = await notJson.listInbox("cli").catch((error: unknown) => error);
    expect(malformed).toBeInstanceOf(AgentCliMalformedError);
    expect((malformed as AgentCliMalformedError).detail).toContain("not JSON");
    expect((malformed as AgentCliMalformedError).detail).toContain("this is not json");

    const wrongShape = new CliAgentTransport(async () => ({
      exitCode: 0,
      stdout: JSON.stringify({ session: "cli", messages: "nope" }),
      stderr: "",
    }));
    await expect(wrongShape.listInbox("cli")).rejects.toBeInstanceOf(
      AgentCliMalformedError,
    );

    const unknownState = new CliAgentTransport(
      runnerReturning({
        session: "cli",
        tasks: [taskRow("paused")],
      }),
    );
    const stateError = await unknownState
      .listTasks("cli")
      .catch((error: unknown) => error);
    expect(stateError).toBeInstanceOf(AgentCliMalformedError);
    expect((stateError as AgentCliMalformedError).detail).toContain("paused");
  });

  it("surfaces a non-zero CLI exit with its exact stderr", async () => {
    const transport = new CliAgentTransport(async () => ({
      exitCode: 1,
      stdout: "",
      stderr: "MAILBOX-FULL: ses_b has 512 undelivered messages (cap 512)\n",
    }));
    const error = await transport
      .sendMessage({ from: "cli", to: "ses_b", body: "hi" })
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(AgentCliExitedError);
    expect((error as AgentCliExitedError).exitCode).toBe(1);
    expect((error as AgentCliExitedError).stderr).toContain("MAILBOX-FULL");
  });

  it("refuses bad input locally and never invokes the runner", async () => {
    const run = vi.fn<CliRunner>(async () => ({
      exitCode: 0,
      stdout: "{}",
      stderr: "",
    }));
    const transport = new CliAgentTransport(run);
    await expect(transport.listInbox("bad session!")).rejects.toBeInstanceOf(
      AgentPanelBadRequestError,
    );
    await expect(
      transport.sendMessage({ from: "cli", to: "ses_b", body: "   " }),
    ).rejects.toBeInstanceOf(AgentPanelBadRequestError);
    await expect(
      transport.sendMessage({ from: "cli", to: "-rf", body: "hi" }),
    ).rejects.toBeInstanceOf(AgentPanelBadRequestError);
    expect(run).not.toHaveBeenCalled();
  });
});

