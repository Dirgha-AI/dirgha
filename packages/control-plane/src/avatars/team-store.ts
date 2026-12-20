/**
 * Avatar teams persistence: teams, team members, group-chat messages with
 * `@Name` delegation and team tasks.
 *
 * All access is workspace-scoped: every SELECT/UPDATE/DELETE carries the
 * workspace id so a cross-workspace id reads as missing. Multi-row writes
 * (team + captain member, message + delegated tasks) run in a transaction.
 */

import type { DatabaseSync } from "node:sqlite";
import type { Repository } from "../db/repository.ts";
import { newId } from "../lib/crypto.ts";

type Row = Record<string, unknown>;

function str(value: unknown): string {
  return typeof value === "string" ? value : value === null || value === undefined ? "" : String(value);
}

function nullableStr(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function num(value: unknown): number {
  return typeof value === "number" ? value : Number(value ?? 0);
}

export type TeamMemberRole = "captain" | "specialist";
export type TaskStatus = "queued" | "working" | "waiting" | "complete" | "failed" | "cancelled";

export interface AvatarLite {
  id: string;
  workspaceId: string;
  name: string;
  role: string;
  status: string;
  model: string;
  instructionsVersion: number;
}

export interface FleetAvatarDto {
  id: string;
  name: string;
  role: string;
  status: string;
  model: string;
  instructionsVersion: number;
}

export interface TeamDto {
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

export interface TeamMemberDto {
  avatarId: string;
  memberRole: TeamMemberRole;
  joinedAt: string;
  avatar: {
    id: string;
    name: string;
    role: string;
    status: string;
    model: string;
  };
}

export interface Mention {
  avatarId: string;
  name: string;
}

export interface TeamMessageDto {
  id: string;
  teamId: string;
  workspaceId: string;
  senderAvatarId: string | null;
  senderUserId: string | null;
  content: string;
  mentions: Mention[];
  taskId: string | null;
  createdAt: string;
}

export interface AvatarTaskDto {
  id: string;
  workspaceId: string;
  teamId: string | null;
  avatarId: string | null;
  title: string;
  description: string;
  status: TaskStatus;
  createdBy: string | null;
  creatorType: "user" | "avatar";
  sourceMessageId: string | null;
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
}

// ── avatars (read-only from the Avatars core table) ─────────────────────────

const AVATAR_LITE_COLUMNS =
  "id, workspace_id, name, role, status, model, instructions_version";

function toAvatarLite(row: Row): AvatarLite {
  return {
    id: str(row.id),
    workspaceId: str(row.workspace_id),
    name: str(row.name),
    role: str(row.role),
    status: str(row.status),
    model: str(row.model),
    instructionsVersion: num(row.instructions_version),
  };
}

export function getAvatar(db: DatabaseSync, workspaceId: string, avatarId: string): AvatarLite | undefined {
  const row = db
    .prepare(`SELECT ${AVATAR_LITE_COLUMNS} FROM avatars WHERE id = ? AND workspace_id = ?`)
    .get(avatarId, workspaceId) as Row | undefined;
  return row ? toAvatarLite(row) : undefined;
}

export function listFleet(db: DatabaseSync, workspaceId: string): FleetAvatarDto[] {
  const rows = db
    .prepare(
      `SELECT ${AVATAR_LITE_COLUMNS} FROM avatars WHERE workspace_id = ? ORDER BY created_at ASC, rowid ASC`,
    )
    .all(workspaceId) as Row[];
  return rows.map((row) => {
    const avatar = toAvatarLite(row);
    return {
      id: avatar.id,
      name: avatar.name,
      role: avatar.role,
      status: avatar.status,
      model: avatar.model,
      instructionsVersion: avatar.instructionsVersion,
    };
  });
}

// ── teams ───────────────────────────────────────────────────────────────────

const TEAM_SELECT = `
  SELECT t.*,
         (SELECT COUNT(*) FROM avatar_team_members m
           WHERE m.team_id = t.id AND m.workspace_id = t.workspace_id) AS member_count
    FROM avatar_teams t
`;

function toTeamDto(row: Row): TeamDto {
  return {
    id: str(row.id),
    workspaceId: str(row.workspace_id),
    name: str(row.name),
    description: str(row.description),
    leadAvatarId: nullableStr(row.lead_avatar_id),
    memberCount: num(row.member_count),
    budgetCents: num(row.budget_cents),
    spentCents: num(row.spent_cents),
    createdAt: str(row.created_at),
    updatedAt: str(row.updated_at),
  };
}

export function getTeam(db: DatabaseSync, workspaceId: string, teamId: string): TeamDto | undefined {
  const row = db
    .prepare(`${TEAM_SELECT} WHERE t.id = ? AND t.workspace_id = ?`)
    .get(teamId, workspaceId) as Row | undefined;
  return row ? toTeamDto(row) : undefined;
}

export function listTeams(db: DatabaseSync, workspaceId: string): TeamDto[] {
  const rows = db
    .prepare(`${TEAM_SELECT} WHERE t.workspace_id = ? ORDER BY t.created_at ASC, t.rowid ASC`)
    .all(workspaceId) as Row[];
  return rows.map(toTeamDto);
}

export interface CreateTeamInput {
  id: string;
  workspaceId: string;
  name: string;
  description: string;
  leadAvatarId: string | null;
  budgetCents?: number;
  createdBy: string;
  nowIso: string;
}

export function createTeam(repo: Repository, input: CreateTeamInput): TeamDto {
  return repo.transaction(() => {
    repo.db
      .prepare(
        `INSERT INTO avatar_teams (id, workspace_id, name, description, lead_avatar_id, budget_cents, created_by, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.id,
        input.workspaceId,
        input.name,
        input.description,
        input.leadAvatarId,
        input.budgetCents ?? 0,
        input.createdBy,
        input.nowIso,
        input.nowIso,
      );
    if (input.leadAvatarId) {
      repo.db
        .prepare(
          `INSERT INTO avatar_team_members (team_id, avatar_id, workspace_id, member_role, joined_at)
           VALUES (?, ?, ?, 'captain', ?)
           ON CONFLICT(team_id, avatar_id) DO UPDATE SET member_role = 'captain'`,
        )
        .run(input.id, input.leadAvatarId, input.workspaceId, input.nowIso);
    }
    return getTeam(repo.db, input.workspaceId, input.id) as TeamDto;
  });
}

export interface UpdateTeamPatch {
  name?: string;
  description?: string;
  leadAvatarId?: string | null;
  budgetCents?: number;
}

export function updateTeam(
  db: DatabaseSync,
  workspaceId: string,
  teamId: string,
  patch: UpdateTeamPatch,
  updatedAt: string,
): TeamDto | undefined {
  const sets: string[] = ["updated_at = ?"];
  const params: Array<string | number | null> = [updatedAt];
  if (patch.name !== undefined) {
    sets.push("name = ?");
    params.push(patch.name);
  }
  if (patch.description !== undefined) {
    sets.push("description = ?");
    params.push(patch.description);
  }
  if (patch.leadAvatarId !== undefined) {
    sets.push("lead_avatar_id = ?");
    params.push(patch.leadAvatarId);
  }
  if (patch.budgetCents !== undefined) {
    sets.push("budget_cents = ?");
    params.push(patch.budgetCents);
  }
  params.push(teamId, workspaceId);
  db.prepare(`UPDATE avatar_teams SET ${sets.join(", ")} WHERE id = ? AND workspace_id = ?`).run(...params);
  return getTeam(db, workspaceId, teamId);
}

export function deleteTeam(db: DatabaseSync, workspaceId: string, teamId: string): boolean {
  const result = db.prepare("DELETE FROM avatar_teams WHERE id = ? AND workspace_id = ?").run(teamId, workspaceId);
  return Number(result.changes) > 0;
}

// ── team members ────────────────────────────────────────────────────────────

const MEMBER_SELECT = `
  SELECT m.avatar_id, m.member_role, m.joined_at,
         a.id AS a_id, a.name AS a_name, a.role AS a_role, a.status AS a_status, a.model AS a_model
    FROM avatar_team_members m
    JOIN avatars a ON a.id = m.avatar_id AND a.workspace_id = m.workspace_id
`;

function toMemberDto(row: Row): TeamMemberDto {
  return {
    avatarId: str(row.avatar_id),
    memberRole: str(row.member_role) as TeamMemberRole,
    joinedAt: str(row.joined_at),
    avatar: {
      id: str(row.a_id),
      name: str(row.a_name),
      role: str(row.a_role),
      status: str(row.a_status),
      model: str(row.a_model),
    },
  };
}

export function listTeamMembers(db: DatabaseSync, workspaceId: string, teamId: string): TeamMemberDto[] {
  const rows = db
    .prepare(`${MEMBER_SELECT} WHERE m.team_id = ? AND m.workspace_id = ? ORDER BY m.joined_at ASC, m.rowid ASC`)
    .all(teamId, workspaceId) as Row[];
  return rows.map(toMemberDto);
}

export function getTeamMember(
  db: DatabaseSync,
  workspaceId: string,
  teamId: string,
  avatarId: string,
): TeamMemberDto | undefined {
  const row = db
    .prepare(`${MEMBER_SELECT} WHERE m.team_id = ? AND m.workspace_id = ? AND m.avatar_id = ?`)
    .get(teamId, workspaceId, avatarId) as Row | undefined;
  return row ? toMemberDto(row) : undefined;
}

export function getTeamMemberRole(
  db: DatabaseSync,
  workspaceId: string,
  teamId: string,
  avatarId: string,
): TeamMemberRole | null {
  const row = db
    .prepare("SELECT member_role FROM avatar_team_members WHERE team_id = ? AND workspace_id = ? AND avatar_id = ?")
    .get(teamId, workspaceId, avatarId) as Row | undefined;
  if (!row) return null;
  return str(row.member_role) === "captain" ? "captain" : "specialist";
}

export interface UpsertTeamMemberInput {
  workspaceId: string;
  teamId: string;
  avatarId: string;
  memberRole: TeamMemberRole;
  nowIso: string;
}

export function upsertTeamMember(db: DatabaseSync, input: UpsertTeamMemberInput): TeamMemberDto {
  db.prepare(
    `INSERT INTO avatar_team_members (team_id, avatar_id, workspace_id, member_role, joined_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(team_id, avatar_id) DO UPDATE SET member_role = excluded.member_role`,
  ).run(input.teamId, input.avatarId, input.workspaceId, input.memberRole, input.nowIso);
  return getTeamMember(db, input.workspaceId, input.teamId, input.avatarId) as TeamMemberDto;
}

export function deleteTeamMember(
  db: DatabaseSync,
  workspaceId: string,
  teamId: string,
  avatarId: string,
): boolean {
  const result = db
    .prepare("DELETE FROM avatar_team_members WHERE team_id = ? AND workspace_id = ? AND avatar_id = ?")
    .run(teamId, workspaceId, avatarId);
  return Number(result.changes) > 0;
}

export interface TeamBudgetRow {
  id: string;
  budgetCents: number;
  spentCents: number;
}

/** Teams the avatar belongs to that carry a positive spend budget. */
export function listTeamBudgetsForAvatar(
  db: DatabaseSync,
  workspaceId: string,
  avatarId: string,
): TeamBudgetRow[] {
  const rows = db
    .prepare(
      `SELECT t.id, t.budget_cents, t.spent_cents
         FROM avatar_team_members m
         JOIN avatar_teams t ON t.id = m.team_id AND t.workspace_id = m.workspace_id
        WHERE m.workspace_id = ? AND m.avatar_id = ? AND t.budget_cents > 0
        ORDER BY t.created_at ASC, t.rowid ASC`,
    )
    .all(workspaceId, avatarId) as Row[];
  return rows.map((row) => ({
    id: str(row.id),
    budgetCents: num(row.budget_cents),
    spentCents: num(row.spent_cents),
  }));
}

export function applyTeamUsage(
  repo: Repository,
  workspaceId: string,
  teamId: string,
  cents: number,
  nowIso: string,
): boolean {
  const result = repo.db
    .prepare(
      `UPDATE avatar_teams
          SET spent_cents = spent_cents + ?, updated_at = ?
        WHERE id = ? AND workspace_id = ?`,
    )
    .run(cents, nowIso, teamId, workspaceId);
  return Number(result.changes) === 1;
}

// ── mentions ────────────────────────────────────────────────────────────────

/**
 * Parse `@Name` mentions against team member names, case-insensitively.
 * Longer names are matched first and their span is masked so a shorter member
 * name nested inside a longer one cannot double-fire. Deduped by avatar id and
 * never includes the sender. Returned in order of first appearance.
 */
export function parseMentions(
  content: string,
  members: Array<{ avatarId: string; name: string }>,
  senderAvatarId: string | null,
): Mention[] {
  const haystack = content.toLowerCase();
  const masked = new Array<boolean>(haystack.length).fill(false);
  const candidates = members
    .filter((member) => member.avatarId !== senderAvatarId && member.name.trim().length > 0)
    .sort((a, b) => b.name.length - a.name.length || a.avatarId.localeCompare(b.avatarId));

  const seen = new Set<string>();
  const found: Array<{ at: number; mention: Mention }> = [];

  for (const member of candidates) {
    const needle = `@${member.name}`.toLowerCase();
    let from = 0;
    let firstAt = -1;
    while (from <= haystack.length - needle.length) {
      const index = haystack.indexOf(needle, from);
      if (index === -1) break;
      let free = true;
      for (let i = index; i < index + needle.length; i += 1) {
        if (masked[i]) {
          free = false;
          break;
        }
      }
      if (free) {
        for (let i = index; i < index + needle.length; i += 1) masked[i] = true;
        if (firstAt === -1) firstAt = index;
      }
      from = index + needle.length;
    }
    if (firstAt !== -1 && !seen.has(member.avatarId)) {
      seen.add(member.avatarId);
      found.push({ at: firstAt, mention: { avatarId: member.avatarId, name: member.name } });
    }
  }

  found.sort((a, b) => a.at - b.at || a.mention.avatarId.localeCompare(b.mention.avatarId));
  return found.map((entry) => entry.mention);
}

// ── messages ────────────────────────────────────────────────────────────────

function parseMentionsJson(raw: string): Mention[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((item): item is Record<string, unknown> => typeof item === "object" && item !== null)
      .filter((item) => typeof item.avatarId === "string" && typeof item.name === "string")
      .map((item) => ({ avatarId: item.avatarId as string, name: item.name as string }));
  } catch {
    return [];
  }
}

function toMessageDto(row: Row): TeamMessageDto {
  return {
    id: str(row.id),
    teamId: str(row.team_id),
    workspaceId: str(row.workspace_id),
    senderAvatarId: nullableStr(row.sender_avatar_id),
    senderUserId: nullableStr(row.sender_user_id),
    content: str(row.content),
    mentions: parseMentionsJson(str(row.mentions_json)),
    taskId: nullableStr(row.task_id),
    createdAt: str(row.created_at),
  };
}

export function listTeamMessages(db: DatabaseSync, workspaceId: string, teamId: string): TeamMessageDto[] {
  const rows = db
    .prepare(
      `SELECT * FROM avatar_team_messages
        WHERE team_id = ? AND workspace_id = ?
        ORDER BY created_at ASC, rowid ASC`,
    )
    .all(teamId, workspaceId) as Row[];
  return rows.map(toMessageDto);
}

/** Last `limit` messages for a team, returned oldest-first. */
export function listRecentTeamMessages(
  db: DatabaseSync,
  workspaceId: string,
  teamId: string,
  limit: number,
): TeamMessageDto[] {
  const rows = db
    .prepare(
      `SELECT * FROM (
         SELECT rowid AS rid, * FROM avatar_team_messages
          WHERE team_id = ? AND workspace_id = ?
          ORDER BY created_at DESC, rowid DESC
          LIMIT ?
       ) ORDER BY created_at ASC, rid ASC`,
    )
    .all(teamId, workspaceId, limit) as Row[];
  return rows.map(toMessageDto);
}

export interface CreateMessageDelegationInput {
  messageId: string;
  workspaceId: string;
  teamId: string;
  senderAvatarId: string | null;
  senderUserId: string;
  content: string;
  mentions: Mention[];
  createdBy: string;
  nowIso: string;
}

export interface CreateMessageDelegationResult {
  message: TeamMessageDto;
  delegatedTasks: AvatarTaskDto[];
}

/**
 * Insert the group message and one queued `avatar_tasks` row per mentioned
 * Avatar in a single transaction. The message's `task_id` points at the first
 * delegated task (each task carries `source_message_id` back to the message).
 */
export function createMessageWithDelegations(
  repo: Repository,
  input: CreateMessageDelegationInput,
): CreateMessageDelegationResult {
  return repo.transaction(() => {
    const db = repo.db;
    db.prepare(
      `INSERT INTO avatar_team_messages
         (id, team_id, workspace_id, sender_avatar_id, sender_user_id, content, mentions_json, task_id, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?)`,
    ).run(
      input.messageId,
      input.teamId,
      input.workspaceId,
      input.senderAvatarId,
      input.senderUserId,
      input.content,
      JSON.stringify(input.mentions),
      input.nowIso,
    );

    const delegatedTasks: AvatarTaskDto[] = [];
    for (const mention of input.mentions) {
      const taskId = newId("task");
      db.prepare(
        `INSERT INTO avatar_tasks
           (id, workspace_id, team_id, avatar_id, title, description, status, created_by, creator_type,
            source_message_id, created_at, updated_at, completed_at)
         VALUES (?, ?, ?, ?, ?, ?, 'queued', ?, 'user', ?, ?, ?, NULL)`,
      ).run(
        taskId,
        input.workspaceId,
        input.teamId,
        mention.avatarId,
        input.content.slice(0, 120),
        input.content,
        input.createdBy,
        input.messageId,
        input.nowIso,
        input.nowIso,
      );
      delegatedTasks.push(getTask(db, input.workspaceId, taskId) as AvatarTaskDto);
    }

    const firstTaskId = delegatedTasks[0]?.id ?? null;
    if (firstTaskId) {
      db.prepare("UPDATE avatar_team_messages SET task_id = ? WHERE id = ? AND workspace_id = ?").run(
        firstTaskId,
        input.messageId,
        input.workspaceId,
      );
    }
    const row = db
      .prepare("SELECT * FROM avatar_team_messages WHERE id = ? AND workspace_id = ?")
      .get(input.messageId, input.workspaceId) as Row;
    return { message: toMessageDto(row), delegatedTasks };
  });
}

// ── tasks ───────────────────────────────────────────────────────────────────

function toTaskDto(row: Row): AvatarTaskDto {
  return {
    id: str(row.id),
    workspaceId: str(row.workspace_id),
    teamId: nullableStr(row.team_id),
    avatarId: nullableStr(row.avatar_id),
    title: str(row.title),
    description: str(row.description),
    status: str(row.status) as TaskStatus,
    createdBy: nullableStr(row.created_by),
    creatorType: str(row.creator_type) === "avatar" ? "avatar" : "user",
    sourceMessageId: nullableStr(row.source_message_id),
    createdAt: str(row.created_at),
    updatedAt: str(row.updated_at),
    completedAt: nullableStr(row.completed_at),
  };
}

export function getTask(db: DatabaseSync, workspaceId: string, taskId: string): AvatarTaskDto | undefined {
  const row = db
    .prepare("SELECT * FROM avatar_tasks WHERE id = ? AND workspace_id = ?")
    .get(taskId, workspaceId) as Row | undefined;
  return row ? toTaskDto(row) : undefined;
}

export interface ListTasksFilters {
  teamId?: string;
  avatarId?: string;
  status?: TaskStatus;
}

export function listTasks(db: DatabaseSync, workspaceId: string, filters: ListTasksFilters = {}): AvatarTaskDto[] {
  const clauses: string[] = ["workspace_id = ?"];
  const params: string[] = [workspaceId];
  if (filters.teamId !== undefined) {
    clauses.push("team_id = ?");
    params.push(filters.teamId);
  }
  if (filters.avatarId !== undefined) {
    clauses.push("avatar_id = ?");
    params.push(filters.avatarId);
  }
  if (filters.status !== undefined) {
    clauses.push("status = ?");
    params.push(filters.status);
  }
  const rows = db
    .prepare(`SELECT * FROM avatar_tasks WHERE ${clauses.join(" AND ")} ORDER BY created_at DESC, rowid DESC`)
    .all(...params) as Row[];
  return rows.map(toTaskDto);
}

export interface CreateTaskInput {
  id: string;
  workspaceId: string;
  teamId: string | null;
  avatarId: string | null;
  title: string;
  description: string;
  status: TaskStatus;
  createdBy: string;
  creatorType: "user" | "avatar";
  sourceMessageId: string | null;
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
}

export function createTask(db: DatabaseSync, input: CreateTaskInput): AvatarTaskDto {
  db.prepare(
    `INSERT INTO avatar_tasks
       (id, workspace_id, team_id, avatar_id, title, description, status, created_by, creator_type,
        source_message_id, created_at, updated_at, completed_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    input.id,
    input.workspaceId,
    input.teamId,
    input.avatarId,
    input.title,
    input.description,
    input.status,
    input.createdBy,
    input.creatorType,
    input.sourceMessageId,
    input.createdAt,
    input.updatedAt,
    input.completedAt,
  );
  return getTask(db, input.workspaceId, input.id) as AvatarTaskDto;
}

export interface UpdateTaskPatch {
  status?: TaskStatus;
  title?: string;
  description?: string;
  avatarId?: string | null;
  completedAt: string | null;
  updatedAt: string;
}

export function updateTask(
  db: DatabaseSync,
  workspaceId: string,
  taskId: string,
  patch: UpdateTaskPatch,
): AvatarTaskDto | undefined {
  const sets: string[] = ["updated_at = ?", "completed_at = ?"];
  const params: Array<string | null> = [patch.updatedAt, patch.completedAt];
  if (patch.status !== undefined) {
    sets.push("status = ?");
    params.push(patch.status);
  }
  if (patch.title !== undefined) {
    sets.push("title = ?");
    params.push(patch.title);
  }
  if (patch.description !== undefined) {
    sets.push("description = ?");
    params.push(patch.description);
  }
  if (patch.avatarId !== undefined) {
    sets.push("avatar_id = ?");
    params.push(patch.avatarId);
  }
  params.push(taskId, workspaceId);
  db.prepare(`UPDATE avatar_tasks SET ${sets.join(", ")} WHERE id = ? AND workspace_id = ?`).run(...params);
  return getTask(db, workspaceId, taskId);
}
