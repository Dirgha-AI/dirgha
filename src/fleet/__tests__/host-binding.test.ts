import { describe, expect, it } from "vitest";
import { dispatchHostTask, partitionSubtasks } from "../runner.js";
import { HostDeniedError, HostUnreachableError } from "../host-client.js";
import type { HostDispatchClient, FleetAgent, FleetSubtask } from "../types.js";
import type { HostGrant } from "../host-client.js";

function agentFor(subtask: FleetSubtask): FleetAgent {
  return {
    id: subtask.id,
    subtask,
    status: "pending",
    worktreePath: "",
    branchName: "",
    startedAt: 0,
    output: "",
    bytesWritten: 0,
    usage: { inputTokens: 0, outputTokens: 0, cachedTokens: 0, costUsd: 0 },
  };
}

interface FakeFleetHosts {
  client: HostDispatchClient;
  attempts: Map<string, number>;
  /** Per-host record of commands the host actually received. */
  ledgers: Map<string, string[]>;
}

function fakeHosts(options: { down?: string[]; ungoverned?: string[] } = {}): FakeFleetHosts {
  const attempts = new Map<string, number>();
  const ledgers = new Map<string, string[]>();
  const client: HostDispatchClient = {
    async grant(hostId: string): Promise<HostGrant> {
      if (options.ungoverned?.includes(hostId)) throw new HostDeniedError(hostId);
      return { hostId, ruleId: "HOST-EXEC-01", manifestPath: `/state/${hostId}/manifest.json` };
    },
    async dispatch(grant: HostGrant, command: string) {
      attempts.set(grant.hostId, (attempts.get(grant.hostId) ?? 0) + 1);
      if (options.down?.includes(grant.hostId)) {
        throw new HostUnreachableError(grant.hostId, "connection refused");
      }
      const ledger = ledgers.get(grant.hostId) ?? [];
      ledger.push(command);
      ledgers.set(grant.hostId, ledger);
      return { stdout: `ran on ${grant.hostId}\n`, stderr: "", exitCode: 0 };
    },
  };
  return { client, attempts, ledgers };
}

describe("fleet host binding", () => {
  it("fleet_run_never_migrates_a_task_between_hosts", async () => {
    const hosts = fakeHosts({ down: ["host-aaaa"] });
    const doomed = agentFor({ id: "doomed", title: "doomed", task: "echo lost", host: "host-aaaa" });
    const kept = agentFor({ id: "kept", title: "kept", task: "echo kept", host: "host-bbbb" });

    await Promise.all([dispatchHostTask(doomed, hosts.client), dispatchHostTask(kept, hosts.client)]);

    expect(doomed.status).toBe("lost");
    expect(doomed.lossReason).toContain("HOST-UNREACHABLE");
    expect(doomed.hostId).toBe("host-aaaa");

    // The work never appears anywhere else: host-b's ledger holds only its own task.
    expect(hosts.ledgers.get("host-bbbb")).toEqual(["echo kept"]);
    expect(hosts.ledgers.get("host-aaaa")).toBeUndefined();

    // And it is not retried: one attempt, then terminal.
    expect(hosts.attempts.get("host-aaaa")).toBe(1);
    expect(kept.status).toBe("completed");
  });

  it("task_without_a_host_uses_the_local_path", async () => {
    const subtasks: FleetSubtask[] = [
      { id: "local", title: "local", task: "edit a file" },
      { id: "on-host", title: "on host", task: "echo hi", host: "host-aaaa" },
    ];
    const { local, host } = partitionSubtasks(subtasks);
    expect(local.map((subtask) => subtask.id)).toEqual(["local"]);
    expect(host.map((subtask) => subtask.id)).toEqual(["on-host"]);

    // A hostless task cannot reach the host path even if something routed it there by mistake.
    const hosts = fakeHosts();
    await expect(dispatchHostTask(agentFor(subtasks[0]), hosts.client)).rejects.toThrow(/requires a subtask that names a host/);
    expect(hosts.attempts.size).toBe(0);
    expect(hosts.ledgers.size).toBe(0);
  });

  it("task_for_ungranted_host_never_dispatches", async () => {
    const hosts = fakeHosts({ ungoverned: ["host-cccc"] });
    const agent = agentFor({ id: "ungoverned", title: "ungoverned", task: "echo nope", host: "host-cccc" });

    await dispatchHostTask(agent, hosts.client);

    expect(agent.status).toBe("failed");
    expect(agent.error).toContain("HOST-SCOPE-NO-RULE");
    expect(agent.error).toContain("host-cccc");
    expect(hosts.attempts.size).toBe(0);
    expect(hosts.ledgers.size).toBe(0);
  });

  it("a non-zero host exit fails the task instead of reporting success", async () => {
    const client: HostDispatchClient = {
      async grant(hostId) {
        return { hostId, ruleId: "HOST-EXEC-01", manifestPath: "/state/x/manifest.json" };
      },
      async dispatch() {
        return { stdout: "", stderr: "boom", exitCode: 2 };
      },
    };
    const agent = agentFor({ id: "exit", title: "exit", task: "false", host: "host-bbbb" });
    await dispatchHostTask(agent, client);
    expect(agent.status).toBe("failed");
    expect(agent.error).toContain("exited 2");
  });
});
