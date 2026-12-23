/**
 * Offline tests for `dirgha team` — help, the JSON envelope, exit codes and
 * the control-plane request shape. Every request is served by an injected
 * `fetch`; nothing touches the network and no test writes outside memory.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import { findSubcommand } from "../index.js";
import {
  TEAM_MEMBER_ROLES,
  WORKSPACE_ROLES,
  createTeamSubcommand,
  teamSubcommand,
} from "../team.js";

interface Captured {
  code: number;
  out: string;
  err: string;
}

interface Call {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: string | undefined;
}

function fakeFetch(status: number, payload: unknown): { fetchImpl: typeof fetch; calls: Call[] } {
  const calls: Call[] = [];
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({
      url: String(input),
      method: init?.method ?? "GET",
      headers: (init?.headers ?? {}) as Record<string, string>,
      body: typeof init?.body === "string" ? init.body : undefined,
    });
    return new Response(JSON.stringify(payload), {
      status,
      headers: { "content-type": "application/json" },
    });
  }) as unknown as typeof fetch;
  return { fetchImpl, calls };
}

async function run(
  fetchImpl: typeof fetch,
  args: string[],
  env: NodeJS.ProcessEnv = {
    DIRGHA_CONTROL_PLANE_URL: "http://cp.example",
    DIRGHA_CONTROL_PLANE_TOKEN: "drg_test",
    DIRGHA_WORKSPACE_ID: "wsp_1",
  },
): Promise<Captured> {
  const out: string[] = [];
  const err: string[] = [];
  const outSpy = vi.spyOn(process.stdout, "write").mockImplementation((chunk: unknown) => {
    out.push(String(chunk));
    return true;
  });
  const errSpy = vi.spyOn(process.stderr, "write").mockImplementation((chunk: unknown) => {
    err.push(String(chunk));
    return true;
  });
  try {
    const subcommand = createTeamSubcommand({ fetchImpl, env });
    const code = await subcommand.run(args, { cwd: process.cwd() });
    return { code, out: out.join(""), err: err.join("") };
  } finally {
    outSpy.mockRestore();
    errSpy.mockRestore();
  }
}

const TEAM = {
  id: "team_1",
  workspaceId: "wsp_1",
  name: "Platform",
  description: "Platform crew",
  leadAvatarId: "avt_1",
  memberCount: 2,
  budgetCents: 5000,
  spentCents: 1250,
  createdAt: "2026-12-20T10:00:00.000Z",
  updatedAt: "2026-12-21T10:00:00.000Z",
};

const MEMBER_CAPTAIN = {
  avatarId: "avt_1",
  memberRole: "captain",
  joinedAt: "2026-12-20T10:00:00.000Z",
  avatar: { id: "avt_1", name: "Atlas", role: "engineer", status: "idle", model: "m-1" },
};

const MEMBER_SPECIALIST = {
  avatarId: "avt_2",
  memberRole: "specialist",
  joinedAt: "2026-12-20T11:00:00.000Z",
  avatar: { id: "avt_2", name: "Bolt", role: "engineer", status: "working", model: "m-1" },
};

afterEach(() => {
  vi.restoreAllMocks();
});

describe("dirgha team", () => {
  it("registers the verb and prints help without connecting", async () => {
    expect(await findSubcommand("team")).toBe(teamSubcommand);
    expect(teamSubcommand.name).toBe("team");

    const { fetchImpl, calls } = fakeFetch(200, {});
    const result = await run(fetchImpl, ["--help"]);
    expect(result.code).toBe(0);
    expect(result.out).toContain("usage: dirgha team");
    expect(result.out).toContain("members invite <teamId> --avatar <avatarId>");
    expect(result.out).toContain("Exit codes: 0 success, 1 request or connection failure, 2 usage error.");
    expect(calls).toHaveLength(0);
  });

  it("lists teams with the JSON envelope and the expected request", async () => {
    const { fetchImpl, calls } = fakeFetch(200, { teams: [TEAM], count: 1 });
    const result = await run(fetchImpl, ["list", "--json"]);
    expect(result.code).toBe(0);
    const envelope = JSON.parse(result.out) as { ok: boolean; data: { count: number; teams: typeof TEAM[] } };
    expect(envelope.ok).toBe(true);
    expect(envelope.data.count).toBe(1);
    expect(envelope.data.teams[0]?.id).toBe("team_1");
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe("http://cp.example/api/v1/workspaces/wsp_1/avatar-teams");
    expect(calls[0]?.method).toBe("GET");
    expect(calls[0]?.headers.authorization).toBe("Bearer drg_test");
  });

  it("prints teams as text plus an honest empty state", async () => {
    const listed = await run(fakeFetch(200, { teams: [TEAM], count: 1 }).fetchImpl, ["list"]);
    expect(listed.code).toBe(0);
    expect(listed.out).toContain("Teams (1)");
    expect(listed.out).toContain("team_1  Platform  members=2  lead=avt_1  budget=$50.00  spent=$12.50");

    const empty = await run(fakeFetch(200, { teams: [], count: 0 }).fetchImpl, ["list"]);
    expect(empty.code).toBe(0);
    expect(empty.out).toContain("No teams in this workspace.");
  });

  it("shows one team with member and task counts", async () => {
    const { fetchImpl, calls } = fakeFetch(200, {
      team: TEAM,
      members: [MEMBER_CAPTAIN, MEMBER_SPECIALIST],
      messages: [{ id: "msg_1" }, { id: "msg_2" }],
      tasks: [
        { id: "task_1", status: "queued", title: "Ship" },
        { id: "task_2", status: "complete", title: "Review" },
      ],
    });
    const result = await run(fetchImpl, ["show", "team_1", "--json"]);
    expect(result.code).toBe(0);
    const envelope = JSON.parse(result.out) as {
      ok: boolean;
      data: { team: typeof TEAM; members: unknown[]; tasks: unknown[]; messageCount: number };
    };
    expect(envelope.ok).toBe(true);
    expect(envelope.data.team.id).toBe("team_1");
    expect(envelope.data.members).toHaveLength(2);
    expect(envelope.data.tasks).toHaveLength(2);
    expect(envelope.data.messageCount).toBe(2);
    expect(calls[0]?.url).toBe("http://cp.example/api/v1/workspaces/wsp_1/avatar-teams/team_1");
  });

  it("lists team members and their team roles", async () => {
    const { fetchImpl } = fakeFetch(200, {
      team: TEAM,
      members: [MEMBER_CAPTAIN, MEMBER_SPECIALIST],
      messages: [],
      tasks: [],
    });
    const json = await run(fetchImpl, ["members", "list", "team_1", "--json"]);
    expect(json.code).toBe(0);
    const envelope = JSON.parse(json.out) as {
      ok: boolean;
      data: { teamId: string; count: number; members: Array<{ memberRole: string }> };
    };
    expect(envelope.data.teamId).toBe("team_1");
    expect(envelope.data.count).toBe(2);
    expect(envelope.data.members.map((member) => member.memberRole)).toEqual(["captain", "specialist"]);

    const text = await run(fakeFetch(200, { team: TEAM, members: [MEMBER_CAPTAIN], messages: [], tasks: [] }).fetchImpl, [
      "members",
      "list",
      "team_1",
    ]);
    expect(text.code).toBe(0);
    expect(text.out).toContain("Members (1) of team team_1");
    expect(text.out).toContain("avt_1  Atlas  role=captain  status=idle");
  });

  it("invites a member with the documented body and defaults to specialist", async () => {
    const { fetchImpl, calls } = fakeFetch(201, { member: MEMBER_SPECIALIST });
    const result = await run(fetchImpl, ["members", "invite", "team_1", "--avatar", "avt_2", "--json"]);
    expect(result.code).toBe(0);
    const envelope = JSON.parse(result.out) as { ok: boolean; data: { member: { avatarId: string } } };
    expect(envelope.ok).toBe(true);
    expect(envelope.data.member.avatarId).toBe("avt_2");
    expect(calls[0]?.method).toBe("POST");
    expect(calls[0]?.url).toBe("http://cp.example/api/v1/workspaces/wsp_1/avatar-teams/team_1/members");
    expect(JSON.parse(calls[0]?.body ?? "{}")).toEqual({ avatarId: "avt_2", memberRole: "specialist" });
  });

  it("passes an explicit team member role and rejects an invalid one as usage", async () => {
    const invited = fakeFetch(201, { member: MEMBER_CAPTAIN });
    const result = await run(invited.fetchImpl, [
      "members",
      "invite",
      "team_1",
      "--avatar",
      "avt_1",
      "--role",
      "captain",
      "--json",
    ]);
    expect(result.code).toBe(0);
    expect(JSON.parse(invited.calls[0]?.body ?? "{}")).toEqual({ avatarId: "avt_1", memberRole: "captain" });

    const rejected = fakeFetch(201, {});
    const bad = await run(rejected.fetchImpl, [
      "members",
      "invite",
      "team_1",
      "--avatar",
      "avt_1",
      "--role",
      "owner",
      "--json",
    ]);
    expect(bad.code).toBe(2);
    expect(JSON.parse(bad.out)).toEqual({
      ok: false,
      error: {
        code: "INVALID_ARGUMENT",
        message: `--role must be one of ${TEAM_MEMBER_ROLES.join(", ")}`,
        hint: "run dirgha team --help",
      },
    });
    expect(rejected.calls).toHaveLength(0);
  });

  it("removes a member and reports the removed pair", async () => {
    const { fetchImpl, calls } = fakeFetch(200, { ok: true });
    const result = await run(fetchImpl, ["members", "remove", "team_1", "--avatar", "avt_2", "--json"]);
    expect(result.code).toBe(0);
    expect(JSON.parse(result.out)).toEqual({ ok: true, data: { removed: true, teamId: "team_1", avatarId: "avt_2" } });
    expect(calls[0]?.method).toBe("DELETE");
    expect(calls[0]?.url).toBe(
      "http://cp.example/api/v1/workspaces/wsp_1/avatar-teams/team_1/members/avt_2",
    );
  });

  it("prints the role matrix offline", async () => {
    const { fetchImpl, calls } = fakeFetch(200, {});
    const result = await run(fetchImpl, ["roles", "--json"]);
    expect(result.code).toBe(0);
    const envelope = JSON.parse(result.out) as {
      ok: boolean;
      data: { roles: Array<{ role: string; teamWrite: boolean }>; teamMemberRoles: string[] };
    };
    expect(envelope.ok).toBe(true);
    expect(envelope.data.roles.map((entry) => entry.role)).toEqual(["viewer", "approver", "admin", "owner"]);
    expect(envelope.data.roles.find((entry) => entry.role === "viewer")?.teamWrite).toBe(false);
    expect(envelope.data.roles.find((entry) => entry.role === "approver")?.teamWrite).toBe(true);
    expect(envelope.data.teamMemberRoles).toEqual(["captain", "specialist"]);
    expect(calls).toHaveLength(0);

    const text = await run(fetchImpl, ["roles"]);
    expect(text.code).toBe(0);
    expect(text.out).toContain("Workspace roles (control-plane role matrix)");
    expect(text.out).toContain("approver  rank 2  team:read team:write");
    expect(WORKSPACE_ROLES).toHaveLength(4);
  });

  it("exits 2 for usage errors without calling the control plane", async () => {
    const { fetchImpl, calls } = fakeFetch(200, {});

    const unknownCommand = await run(fetchImpl, ["bogus", "--json"]);
    expect(unknownCommand.code).toBe(2);
    const unknownEnvelope = JSON.parse(unknownCommand.out) as { ok: boolean; error: { code: string } };
    expect(unknownEnvelope.ok).toBe(false);
    expect(unknownEnvelope.error.code).toBe("INVALID_ARGUMENT");
    expect(unknownEnvelope.error.message).toContain("unknown command");

    const unknownFlag = await run(fetchImpl, ["list", "--bogus", "--json"]);
    expect(unknownFlag.code).toBe(2);
    expect((JSON.parse(unknownFlag.out) as { error: { message: string } }).error.message).toBe(
      "unknown flag --bogus",
    );

    const missingId = await run(fetchImpl, ["show", "--json"]);
    expect(missingId.code).toBe(2);
    expect((JSON.parse(missingId.out) as { error: { message: string } }).error.message).toBe(
      "show requires a <teamId>",
    );

    const missingAvatar = await run(fetchImpl, ["members", "invite", "team_1", "--json"]);
    expect(missingAvatar.code).toBe(2);
    expect((JSON.parse(missingAvatar.out) as { error: { message: string } }).error.message).toBe(
      "members invite requires --avatar <avatarId>",
    );

    const unknownMembers = await run(fetchImpl, ["members", "promote", "team_1", "--json"]);
    expect(unknownMembers.code).toBe(2);

    expect(calls).toHaveLength(0);
  });

  it("maps a missing connection to AUTH_REQUIRED and never calls fetch", async () => {
    const { fetchImpl, calls } = fakeFetch(200, {});
    const result = await run(fetchImpl, ["list", "--json"], {});
    expect(result.code).toBe(1);
    const envelope = JSON.parse(result.out) as { ok: boolean; error: { code: string; message: string } };
    expect(envelope.ok).toBe(false);
    expect(envelope.error.code).toBe("AUTH_REQUIRED");
    expect(envelope.error.message).toContain("connection not configured");
    expect(calls).toHaveLength(0);
  });

  it("maps an unknown team id to NOT_FOUND with exit 1", async () => {
    const { fetchImpl } = fakeFetch(404, { error: { code: "not_found", message: "Avatar team not found" } });
    const result = await run(fetchImpl, ["show", "team_missing", "--json"]);
    expect(result.code).toBe(1);
    expect(JSON.parse(result.out)).toEqual({
      ok: false,
      error: { code: "NOT_FOUND", message: "Avatar team not found" },
    });

    const text = await run(fetchImpl, ["show", "team_missing"]);
    expect(text.code).toBe(1);
    expect(text.err).toContain("team: Avatar team not found");
  });

  it("maps unauthorized and forbidden responses to distinct envelope codes", async () => {
    const unauthorized = await run(fakeFetch(401, { error: { code: "unauthenticated", message: "Authentication required" } }).fetchImpl, [
      "list",
      "--json",
    ]);
    expect(unauthorized.code).toBe(1);
    expect(JSON.parse(unauthorized.out)).toEqual({
      ok: false,
      error: {
        code: "AUTH_REQUIRED",
        message: "Authentication required",
        hint: "check --token / DIRGHA_CONTROL_PLANE_TOKEN",
      },
    });

    const forbidden = await run(
      fakeFetch(403, { error: { code: "forbidden", message: "Requires role approver or higher" } }).fetchImpl,
      ["members", "invite", "team_1", "--avatar", "avt_2", "--json"],
    );
    expect(forbidden.code).toBe(1);
    expect(JSON.parse(forbidden.out)).toEqual({
      ok: false,
      error: {
        code: "FORBIDDEN",
        message: "Requires role approver or higher",
        hint: "the token's workspace role is too low for this command",
      },
    });
  });

  it("reports an unreachable control plane as ENGINE_UNAVAILABLE", async () => {
    const down = (async () => {
      throw new Error("connect ECONNREFUSED");
    }) as unknown as typeof fetch;
    const result = await run(down, ["list", "--json"]);
    expect(result.code).toBe(1);
    const envelope = JSON.parse(result.out) as { ok: boolean; error: { code: string; message: string } };
    expect(envelope.ok).toBe(false);
    expect(envelope.error.code).toBe("ENGINE_UNAVAILABLE");
    expect(envelope.error.message).toContain("cannot reach the control plane");
  });
});
