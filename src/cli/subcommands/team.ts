/**
 * `dirgha team` — workspace teams, members and roles from the CLI.
 *
 * Verbs:
 *   list [--json]
 *   show <teamId> [--json]
 *   members list <teamId> [--json]
 *   members invite <teamId> --avatar <avatarId> [--role captain|specialist] [--json]
 *   members remove <teamId> --avatar <avatarId> [--json]
 *   roles [--json]
 *
 * The team surface is the control plane's avatar-team API
 * (`/api/v1/workspaces/:wid/avatar-teams`), the same data the web console
 * shows. Reads need workspace `viewer`; `members invite` / `members remove`
 * need workspace `approver`, which the control plane enforces. There is no
 * write path here that the control plane does not have: roles are read-only
 * (no role-change route exists) and `roles` prints the role matrix locally.
 *
 * Connection: `--url`, `--token`, `--workspace` or DIRGHA_CONTROL_PLANE_URL,
 * DIRGHA_CONTROL_PLANE_TOKEN, DIRGHA_WORKSPACE_ID. Write verbs need an API
 * token (`drg_...`); a browser session cookie carries CSRF and is not used.
 *
 * Exit codes: 0 success, 1 request/connection failure, 2 usage error.
 * `--json` emits the stable `{ ok, data }` / `{ ok, error }` envelope.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { stderr, stdout } from "node:process";
import { parseFlags } from "../flags.js";
import { emitJson, fail, ok, type JsonErrorCode } from "../json.js";
import type { Subcommand, SubcommandCtx } from "./index.js";

export const TEAM_MEMBER_ROLES = ["captain", "specialist"] as const;
export type TeamMemberRole = (typeof TEAM_MEMBER_ROLES)[number];

export type WorkspaceRole = "owner" | "admin" | "approver" | "viewer";

export interface WorkspaceRoleEntry {
  role: WorkspaceRole;
  rank: number;
  /** Read teams, members, group chat and tasks. */
  teamRead: boolean;
  /** Create/update/delete teams and add or remove team members. */
  teamWrite: boolean;
  /** Manage workspace members, invitations, tokens and policies. */
  workspaceAdmin: boolean;
  summary: string;
}

/**
 * Role matrix as the control plane enforces it: reads are `viewer`, team
 * writes are `approver` (`requireWriter` in
 * `packages/control-plane/src/avatars/team-routes.ts`), and workspace
 * membership, invitation, token and policy changes are `admin`. Owner
 * outranks every other role (`ROLE_RANK` in
 * `packages/control-plane/src/types.ts`).
 */
export const WORKSPACE_ROLES: readonly WorkspaceRoleEntry[] = [
  {
    role: "viewer",
    rank: 1,
    teamRead: true,
    teamWrite: false,
    workspaceAdmin: false,
    summary: "Read workspaces, teams, team members and agent runs",
  },
  {
    role: "approver",
    rank: 2,
    teamRead: true,
    teamWrite: true,
    workspaceAdmin: false,
    summary: "Plus create and delete teams and add or remove team members",
  },
  {
    role: "admin",
    rank: 3,
    teamRead: true,
    teamWrite: true,
    workspaceAdmin: true,
    summary: "Plus manage workspace members, invitations, API tokens and policies",
  },
  {
    role: "owner",
    rank: 4,
    teamRead: true,
    teamWrite: true,
    workspaceAdmin: true,
    summary: "Highest role; grants any role at or below its own rank",
  },
];

export interface TeamMemberAvatar {
  id: string;
  name: string;
  role: string;
  status: string;
  model: string;
}

export interface TeamMember {
  avatarId: string;
  memberRole: TeamMemberRole;
  joinedAt: string;
  avatar: TeamMemberAvatar;
}

export interface TeamSummary {
  id: string;
  workspaceId: string;
  name: string;
  description: string;
  leadAvatarId: string | null;
  memberCount: number;
  budgetCents: number;
  spentCents: number;
  createdAt: string;
  updatedAt: string;
}

export interface TeamTask {
  id: string;
  status: string;
  title: string;
}

export interface TeamDetail {
  team: TeamSummary;
  members: TeamMember[];
  tasks: TeamTask[];
  messages: unknown[];
}

/** One control-plane failure with its HTTP status and API error code. */
export class TeamApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "TeamApiError";
  }
}

export interface TeamApiOptions {
  baseUrl: string;
  token: string;
  workspaceId: string;
  fetchImpl?: typeof fetch;
}

export interface TeamApi {
  listTeams(): Promise<{ teams: TeamSummary[]; count: number }>;
  getTeam(teamId: string): Promise<TeamDetail>;
  addMember(teamId: string, avatarId: string, memberRole: TeamMemberRole): Promise<TeamMember>;
  removeMember(teamId: string, avatarId: string): Promise<void>;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function str(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}

function num(value: unknown, fallback = 0): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function teamFrom(value: unknown): TeamSummary {
  const row = asRecord(value);
  const lead = row.leadAvatarId;
  return {
    id: str(row.id),
    workspaceId: str(row.workspaceId),
    name: str(row.name),
    description: str(row.description),
    leadAvatarId: typeof lead === "string" && lead.length > 0 ? lead : null,
    memberCount: num(row.memberCount),
    budgetCents: num(row.budgetCents),
    spentCents: num(row.spentCents),
    createdAt: str(row.createdAt),
    updatedAt: str(row.updatedAt),
  };
}

function memberFrom(value: unknown): TeamMember {
  const row = asRecord(value);
  const avatar = asRecord(row.avatar);
  return {
    avatarId: str(row.avatarId),
    memberRole: str(row.memberRole) === "captain" ? "captain" : "specialist",
    joinedAt: str(row.joinedAt),
    avatar: {
      id: str(avatar.id),
      name: str(avatar.name),
      role: str(avatar.role),
      status: str(avatar.status),
      model: str(avatar.model),
    },
  };
}

function taskFrom(value: unknown): TeamTask {
  const row = asRecord(value);
  return {
    id: str(row.id),
    status: str(row.status, "queued"),
    title: str(row.title),
  };
}

export function createTeamApi(options: TeamApiOptions): TeamApi {
  const baseUrl = options.baseUrl.replace(/\/+$/, "");
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const workspacePath = `/api/v1/workspaces/${encodeURIComponent(options.workspaceId)}/avatar-teams`;

  async function call<T>(method: string, path: string, payload?: unknown): Promise<T> {
    let response: Response;
    try {
      response = await fetchImpl(`${baseUrl}${path}`, {
        method,
        headers: {
          accept: "application/json",
          authorization: `Bearer ${options.token}`,
          ...(payload === undefined ? {} : { "content-type": "application/json" }),
        },
        body: payload === undefined ? undefined : JSON.stringify(payload),
      });
    } catch (error) {
      throw new TeamApiError(
        0,
        "unreachable",
        `cannot reach the control plane at ${baseUrl}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    const text = await response.text();
    let parsed: unknown;
    if (text.length > 0) {
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = text;
      }
    }
    if (!response.ok) {
      const error = asRecord(asRecord(parsed).error);
      throw new TeamApiError(
        response.status,
        str(error.code, "http_error"),
        str(error.message, `Request failed with ${response.status}`),
      );
    }
    return parsed as T;
  }

  return {
    async listTeams() {
      const body = await call<{ teams?: unknown[]; count?: number }>("GET", workspacePath);
      const teams = (body.teams ?? []).map(teamFrom);
      return { teams, count: typeof body.count === "number" ? body.count : teams.length };
    },
    async getTeam(teamId) {
      const body = await call<{
        team?: unknown;
        members?: unknown[];
        messages?: unknown[];
        tasks?: unknown[];
      }>("GET", `${workspacePath}/${encodeURIComponent(teamId)}`);
      return {
        team: teamFrom(body.team),
        members: (body.members ?? []).map(memberFrom),
        tasks: (body.tasks ?? []).map(taskFrom),
        messages: body.messages ?? [],
      };
    },
    async addMember(teamId, avatarId, memberRole) {
      const body = await call<{ member?: unknown }>(
        "POST",
        `${workspacePath}/${encodeURIComponent(teamId)}/members`,
        { avatarId, memberRole },
      );
      return memberFrom(body.member);
    },
    async removeMember(teamId, avatarId) {
      await call<{ ok?: boolean }>(
        "DELETE",
        `${workspacePath}/${encodeURIComponent(teamId)}/members/${encodeURIComponent(avatarId)}`,
      );
    },
  };
}

const USAGE = `usage: dirgha team <command> [options]

Workspace teams, their members and the workspace role matrix, read from and
written to the control plane (the same data the web console shows).

Commands:
  list [--json]
      List teams in the workspace with member counts and budget.
  show <teamId> [--json]
      One team: details, members, task status counts and recent activity.
  members list <teamId> [--json]
      Team members with their team role (captain or specialist).
  members invite <teamId> --avatar <avatarId> [--role captain|specialist] [--json]
      Add a workspace Avatar to a team (alias: add). Needs team write access.
  members remove <teamId> --avatar <avatarId> [--json]
      Remove an Avatar from a team (alias: rm). Needs team write access.
  roles [--json]
      Workspace role matrix: what owner, admin, approver and viewer may do.

Connection (every command):
  --url <baseUrl>        Control-plane base URL (env DIRGHA_CONTROL_PLANE_URL)
  --token <drg_...>      API token (env DIRGHA_CONTROL_PLANE_TOKEN)
  --workspace <wsp_...>  Workspace id (env DIRGHA_WORKSPACE_ID)

Team reads need workspace role viewer; team writes need approver. The CLI
authenticates with an API token, so a browser session cookie will not work.
Roles are read-only: the control plane has no role-change route.

Exit codes: 0 success, 1 request or connection failure, 2 usage error.
`;

function flagString(flags: Record<string, string | boolean>, name: string): string | undefined {
  const value = flags[name];
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function codeForStatus(status: number): JsonErrorCode {
  if (status === 401) return "AUTH_REQUIRED";
  if (status === 403) return "FORBIDDEN";
  if (status === 404) return "NOT_FOUND";
  if (status === 0) return "ENGINE_UNAVAILABLE";
  if (status === 409 || status === 429) return "CONFLICT";
  if (status >= 400 && status < 500) return "INVALID_ARGUMENT";
  return "INTERNAL";
}

function writeFailure(
  json: boolean,
  code: JsonErrorCode,
  message: string,
  exitCode = 1,
  hint?: string,
): number {
  if (json) emitJson(fail(code, message, hint));
  else stderr.write(`team: ${message}\n`);
  return exitCode;
}

function writeSuccess(json: boolean, data: unknown, text: string): number {
  if (json) emitJson(ok(data));
  else stdout.write(text.endsWith("\n") ? text : `${text}\n`);
  return 0;
}

function usageError(json: boolean, message: string): number {
  return writeFailure(json, "INVALID_ARGUMENT", message, 2, "run dirgha team --help");
}

function failureFromError(json: boolean, error: unknown): number {
  if (error instanceof TeamApiError) {
    const hint =
      error.status === 401
        ? "check --token / DIRGHA_CONTROL_PLANE_TOKEN"
        : error.status === 403
          ? "the token's workspace role is too low for this command"
          : undefined;
    return writeFailure(json, codeForStatus(error.status), error.message, 1, hint);
  }
  const message = error instanceof Error ? error.message : String(error);
  return writeFailure(json, "INTERNAL", message);
}

export interface TeamConnection {
  baseUrl: string;
  token: string;
  workspaceId: string;
}

export function resolveTeamConnection(
  flags: Record<string, string | boolean>,
  env: NodeJS.ProcessEnv,
): TeamConnection | { error: string } {
  const baseUrl = flagString(flags, "url") ?? env.DIRGHA_CONTROL_PLANE_URL?.trim();
  const token = flagString(flags, "token") ?? env.DIRGHA_CONTROL_PLANE_TOKEN?.trim();
  const workspaceId = flagString(flags, "workspace") ?? env.DIRGHA_WORKSPACE_ID?.trim();
  if (!baseUrl || !token || !workspaceId) {
    return {
      error:
        "connection not configured: pass --url, --token and --workspace (or set DIRGHA_CONTROL_PLANE_URL, DIRGHA_CONTROL_PLANE_TOKEN, DIRGHA_WORKSPACE_ID)",
    };
  }
  return { baseUrl, token, workspaceId };
}

function formatCents(cents: number): string {
  return `$${(cents / 100).toFixed(2)}`;
}

function teamLine(team: TeamSummary): string {
  return `  ${team.id}  ${team.name}  members=${team.memberCount}  lead=${team.leadAvatarId ?? "-"}  budget=${formatCents(team.budgetCents)}  spent=${formatCents(team.spentCents)}`;
}

function taskCounts(tasks: TeamTask[]): string {
  const open = tasks.filter(
    (task) => task.status === "queued" || task.status === "working" || task.status === "waiting",
  ).length;
  return `${open} open / ${tasks.length} total`;
}

function memberLine(member: TeamMember): string {
  return `  ${member.avatarId}  ${member.avatar.name}  role=${member.memberRole}  status=${member.avatar.status}  model=${member.avatar.model}`;
}

function membersText(teamId: string, members: TeamMember[]): string {
  if (members.length === 0) return `No members on team ${teamId}.`;
  return [
    `Members (${members.length}) of team ${teamId}`,
    "",
    ...members.map(memberLine),
  ].join("\n");
}

function rolesText(): string {
  const lines = ["Workspace roles (control-plane role matrix)", ""];
  for (const entry of WORKSPACE_ROLES) {
    const rights = [
      entry.teamRead ? "team:read" : null,
      entry.teamWrite ? "team:write" : null,
      entry.workspaceAdmin ? "workspace:admin" : null,
    ].filter((right): right is string => right !== null);
    lines.push(`  ${entry.role.padEnd(9)} rank ${entry.rank}  ${rights.join(" ")}`);
    lines.push(`    ${entry.summary}`);
  }
  lines.push("");
  lines.push(`Team member roles: ${TEAM_MEMBER_ROLES.join(", ")}`);
  return lines.join("\n");
}

export interface TeamCommandDeps {
  fetchImpl?: typeof fetch;
  env?: NodeJS.ProcessEnv;
}

export function createTeamSubcommand(deps: TeamCommandDeps = {}): Subcommand {
  return {
    name: "team",
    description: "Workspace teams, members and the role matrix via the control plane",
    async run(argv: string[], _ctx: SubcommandCtx): Promise<number> {
      const { flags, positionals, unknownFlags } = parseFlags(argv);
      const json = flags.json === true;

      if (
        positionals.length === 0 ||
        positionals[0] === "help" ||
        flags.help === true ||
        flags.h === true
      ) {
        stdout.write(USAGE);
        return 0;
      }

      if (unknownFlags.length > 0) {
        return usageError(json, `unknown flag --${unknownFlags[0]}`);
      }

      const command = positionals[0];
      const env = deps.env ?? process.env;

      if (command === "roles") {
        if (positionals.length > 1) return usageError(json, "roles accepts no arguments");
        return writeSuccess(json, { roles: WORKSPACE_ROLES, teamMemberRoles: TEAM_MEMBER_ROLES }, rolesText());
      }

      if (command === "list") {
        if (positionals.length > 1) return usageError(json, "list accepts no arguments");
        return await withClient(json, (client) => runList(client, json));
      }

      if (command === "show") {
        const teamId = positionals[1];
        if (!teamId) return usageError(json, "show requires a <teamId>");
        if (positionals.length > 2) return usageError(json, "show accepts one <teamId>");
        return await withClient(json, (client) => runShow(client, json, teamId));
      }

      if (command === "members") {
        const sub = positionals[1];
        if (!sub) return usageError(json, "members requires list, invite or remove");
        const teamId = positionals[2];
        if (!teamId) return usageError(json, `members ${sub} requires a <teamId>`);
        if (positionals.length > 3) return usageError(json, `members ${sub} accepts one <teamId>`);

        if (sub === "list") {
          return await withClient(json, (client) => runMembers(client, json, teamId));
        }

        if (sub === "invite" || sub === "add") {
          const avatarId = flagString(flags, "avatar");
          if (!avatarId) return usageError(json, "members invite requires --avatar <avatarId>");
          const roleFlag = flagString(flags, "role") ?? "specialist";
          if (!(TEAM_MEMBER_ROLES as readonly string[]).includes(roleFlag)) {
            return usageError(json, `--role must be one of ${TEAM_MEMBER_ROLES.join(", ")}`);
          }
          return await withClient(json, (client) =>
            runInvite(client, json, teamId, avatarId, roleFlag as TeamMemberRole),
          );
        }

        if (sub === "remove" || sub === "rm") {
          const avatarId = flagString(flags, "avatar");
          if (!avatarId) return usageError(json, "members remove requires --avatar <avatarId>");
          return await withClient(json, (client) => runRemove(client, json, teamId, avatarId));
        }

        return usageError(json, `unknown members command "${sub}" (expected list, invite or remove)`);
      }

      return usageError(json, `unknown command "${command}" (expected list, show, members or roles)`);

      async function withClient(
        asJson: boolean,
        work: (client: TeamApi) => Promise<number>,
      ): Promise<number> {
        const connection = resolveTeamConnection(flags, env);
        if ("error" in connection) {
          return writeFailure(asJson, "AUTH_REQUIRED", connection.error, 1, "see dirgha team --help");
        }
        const client = createTeamApi({
          baseUrl: connection.baseUrl,
          token: connection.token,
          workspaceId: connection.workspaceId,
          ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
        });
        try {
          return await work(client);
        } catch (error) {
          return failureFromError(asJson, error);
        }
      }

      async function runList(client: TeamApi, asJson: boolean): Promise<number> {
        const result = await client.listTeams();
        if (result.teams.length === 0) {
          return writeSuccess(asJson, result, "No teams in this workspace.");
        }
        return writeSuccess(
          asJson,
          result,
          [`Teams (${result.count})`, "", ...result.teams.map(teamLine)].join("\n"),
        );
      }

      async function runShow(client: TeamApi, asJson: boolean, teamId: string): Promise<number> {
        const detail = await client.getTeam(teamId);
        const captains = detail.members.filter((member) => member.memberRole === "captain").length;
        const data = {
          team: detail.team,
          members: detail.members,
          tasks: detail.tasks,
          messageCount: detail.messages.length,
        };
        const text = [
          `team ${detail.team.id}  ${detail.team.name}`,
          `  workspace: ${detail.team.workspaceId}`,
          `  lead:      ${detail.team.leadAvatarId ?? "-"}`,
          `  members:   ${detail.members.length} (captain ${captains} / specialist ${detail.members.length - captains})`,
          `  budget:    ${formatCents(detail.team.budgetCents)} spent ${formatCents(detail.team.spentCents)}`,
          `  tasks:     ${taskCounts(detail.tasks)}`,
          `  messages:  ${detail.messages.length} recent`,
          `  created:   ${detail.team.createdAt}`,
          ...(detail.team.description ? [`  about:     ${detail.team.description}`] : []),
        ].join("\n");
        return writeSuccess(asJson, data, text);
      }

      async function runMembers(client: TeamApi, asJson: boolean, teamId: string): Promise<number> {
        const detail = await client.getTeam(teamId);
        return writeSuccess(
          asJson,
          { teamId, members: detail.members, count: detail.members.length },
          membersText(teamId, detail.members),
        );
      }

      async function runInvite(
        client: TeamApi,
        asJson: boolean,
        teamId: string,
        avatarId: string,
        memberRole: TeamMemberRole,
      ): Promise<number> {
        const member = await client.addMember(teamId, avatarId, memberRole);
        return writeSuccess(
          asJson,
          { member },
          `Added ${member.avatar.name || member.avatarId} to team ${teamId} as ${member.memberRole}.`,
        );
      }

      async function runRemove(client: TeamApi, asJson: boolean, teamId: string, avatarId: string): Promise<number> {
        await client.removeMember(teamId, avatarId);
        return writeSuccess(
          asJson,
          { removed: true, teamId, avatarId },
          `Removed ${avatarId} from team ${teamId}.`,
        );
      }
    },
  };
}

export const teamSubcommand: Subcommand = createTeamSubcommand();
