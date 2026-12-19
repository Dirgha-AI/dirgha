/**
 * Avatar Teams section (desktop, Wave 3) — workspace Teams, group chat with
 * `@Name` delegation, team tasks and Captain approval-gated actions.
 *
 * Every row, count and status comes from the control-plane API for the active
 * workspace; nothing is invented. Captain tools never mutate their target on
 * this path — the response is a pending approval and the UI states that plainly
 * with the real `approvalId`.
 */

import { RefreshCw, Send, Trash2 } from "lucide-react";
import { useEffect, useState, type FormEvent } from "react";
import { useTranslation } from "react-i18next";

import type { ControlPlaneClient } from "../controlplane/controlPlaneClient";
import {
  CAPTAIN_TOOLS,
  type AvatarDto,
  type AvatarTaskStatus,
  type CaptainTool,
  type FleetAvatarDto,
  type TeamDetail,
  type TeamDto,
  type TeamMemberDto,
} from "../controlplane/controlPlaneContract";
import page from "../management/ManagementWorkspace.module.css";
import panelStyles from "./AgentPanel.module.css";
import styles from "./AvatarsPage.module.css";

const MEMBER_ROLE_LABEL: Record<string, string> = {
  captain: "Captain",
  specialist: "Specialist",
};

const TASK_STATUS_LABEL: Record<AvatarTaskStatus, string> = {
  queued: "Queued",
  working: "Working",
  waiting: "Waiting",
  complete: "Complete",
  failed: "Failed",
  cancelled: "Cancelled",
};

const CAPTAIN_TOOL_LABEL: Record<CaptainTool, string> = {
  set_child_instructions: "Set child instructions",
  set_child_model: "Set child model",
  archive_child: "Archive child",
};

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function formatWhen(value: string): string {
  if (!value) return "—";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString();
}

export interface AvatarTeamsSectionProps {
  client: ControlPlaneClient;
  workspaceId: string;
  /** Workspace Avatars loaded once by the connected view; may still be loading. */
  avatars: AvatarDto[] | null;
  avatarsLoading: boolean;
  avatarsError: string | null;
  onRetryAvatars(): void;
  refreshToken: number;
}

export function AvatarTeamsSection({
  client,
  workspaceId,
  avatars,
  avatarsLoading,
  avatarsError,
  onRetryAvatars,
  refreshToken,
}: AvatarTeamsSectionProps) {
  const { t } = useTranslation();

  // ── teams list ───────────────────────────────────────────────────────────
  const [teams, setTeams] = useState<TeamDto[] | null>(null);
  const [teamsLoading, setTeamsLoading] = useState(true);
  const [teamsError, setTeamsError] = useState<string | null>(null);
  const [teamsReload, setTeamsReload] = useState(0);
  const [selectedTeamId, setSelectedTeamId] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    const controller = new AbortController();
    setTeamsLoading(true);
    setTeamsError(null);
    void client
      .listAvatarTeams(workspaceId, controller.signal)
      .then((result) => {
        if (cancelled) return;
        setTeams(result.teams);
        setTeamsError(null);
      })
      .catch((failure: unknown) => {
        if (cancelled) return;
        setTeams(null);
        setTeamsError(errorMessage(failure));
      })
      .finally(() => {
        if (!cancelled) setTeamsLoading(false);
      });
    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [client, workspaceId, teamsReload, refreshToken]);

  const activeTeam =
    teams?.find((team) => team.id === selectedTeamId) ?? teams?.[0] ?? null;
  const activeTeamId = activeTeam?.id ?? null;

  // ── team detail (members, messages, tasks) ───────────────────────────────
  const [detail, setDetail] = useState<TeamDetail | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState<string | null>(null);
  const [detailReload, setDetailReload] = useState(0);

  useEffect(() => {
    if (!activeTeamId) {
      setDetail(null);
      setDetailError(null);
      setDetailLoading(false);
      return;
    }
    let cancelled = false;
    const controller = new AbortController();
    setDetailLoading(true);
    setDetailError(null);
    void client
      .getAvatarTeam(workspaceId, activeTeamId, controller.signal)
      .then((result) => {
        if (cancelled) return;
        setDetail(result);
        setDetailError(null);
      })
      .catch((failure: unknown) => {
        if (cancelled) return;
        setDetail(null);
        setDetailError(errorMessage(failure));
      })
      .finally(() => {
        if (!cancelled) setDetailLoading(false);
      });
    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [client, workspaceId, activeTeamId, detailReload, refreshToken]);

  const currentDetail =
    detail && detail.team.id === activeTeamId ? detail : null;

  const clearTeamScopedState = (): void => {
    setAddMemberId("");
    setMemberError(null);
    setMemberNotice(null);
    setChatError(null);
    setChatNotice(null);
    setCaptainError(null);
    setCaptainPending(null);
    setFleet(null);
    setFleetError(null);
    setActorId("");
    setTargetId("");
    setPayloadText("");
  };

  const selectTeam = (teamId: string): void => {
    setSelectedTeamId(teamId);
    clearTeamScopedState();
  };

  // ── create team ──────────────────────────────────────────────────────────
  const [teamName, setTeamName] = useState("");
  const [teamDescription, setTeamDescription] = useState("");
  const [teamLeadId, setTeamLeadId] = useState("");
  const [creatingTeam, setCreatingTeam] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);
  const [teamNotice, setTeamNotice] = useState<string | null>(null);

  const onCreateTeam = async (event: FormEvent): Promise<void> => {
    event.preventDefault();
    if (creatingTeam || teamName.trim().length === 0) return;
    setCreatingTeam(true);
    setCreateError(null);
    setTeamNotice(null);
    try {
      const created = await client.createAvatarTeam(workspaceId, {
        name: teamName.trim(),
        ...(teamDescription.trim().length > 0
          ? { description: teamDescription.trim() }
          : {}),
        ...(teamLeadId.length > 0 ? { leadAvatarId: teamLeadId } : {}),
      });
      setTeamName("");
      setTeamDescription("");
      setTeamLeadId("");
      setTeamNotice(
        t("avatars.teams.created", "Created team {{name}}.", { name: created.name }),
      );
      selectTeam(created.id);
      setTeamsReload((value) => value + 1);
    } catch (failure) {
      setCreateError(errorMessage(failure));
    } finally {
      setCreatingTeam(false);
    }
  };

  // ── members ──────────────────────────────────────────────────────────────
  const [addMemberId, setAddMemberId] = useState("");
  const [memberBusy, setMemberBusy] = useState<string | null>(null);
  const [memberError, setMemberError] = useState<string | null>(null);
  const [memberNotice, setMemberNotice] = useState<string | null>(null);

  const memberAvatarIds = new Set(
    (currentDetail?.members ?? []).map((member) => member.avatarId),
  );
  const addableAvatars = (avatars ?? []).filter(
    (avatar) => !memberAvatarIds.has(avatar.id),
  );
  const effectiveAddMemberId = addableAvatars.some(
    (avatar) => avatar.id === addMemberId,
  )
    ? addMemberId
    : "";

  const onAddMember = async (event: FormEvent): Promise<void> => {
    event.preventDefault();
    if (!currentDetail || !effectiveAddMemberId || memberBusy !== null) return;
    setMemberBusy("add");
    setMemberError(null);
    setMemberNotice(null);
    try {
      const member = await client.addAvatarTeamMember(
        workspaceId,
        currentDetail.team.id,
        { avatarId: effectiveAddMemberId },
      );
      setAddMemberId("");
      setMemberNotice(
        t("avatars.teams.memberAdded", "Added {{name}} to the team.", {
          name: member.avatar.name,
        }),
      );
      setDetailReload((value) => value + 1);
      setTeamsReload((value) => value + 1);
    } catch (failure) {
      setMemberError(errorMessage(failure));
    } finally {
      setMemberBusy(null);
    }
  };

  const onRemoveMember = async (member: TeamMemberDto): Promise<void> => {
    if (!currentDetail || memberBusy !== null) return;
    setMemberBusy(`remove:${member.avatarId}`);
    setMemberError(null);
    setMemberNotice(null);
    try {
      await client.removeAvatarTeamMember(
        workspaceId,
        currentDetail.team.id,
        member.avatarId,
      );
      setMemberNotice(
        t("avatars.teams.memberRemoved", "Removed {{name}} from the team.", {
          name: member.avatar.name,
        }),
      );
      setDetailReload((value) => value + 1);
      setTeamsReload((value) => value + 1);
    } catch (failure) {
      setMemberError(errorMessage(failure));
    } finally {
      setMemberBusy(null);
    }
  };

  // ── group chat ───────────────────────────────────────────────────────────
  const [chatDraft, setChatDraft] = useState("");
  const [sending, setSending] = useState(false);
  const [chatError, setChatError] = useState<string | null>(null);
  const [chatNotice, setChatNotice] = useState<string | null>(null);

  const onSendMessage = async (event: FormEvent): Promise<void> => {
    event.preventDefault();
    if (!currentDetail || sending || chatDraft.trim().length === 0) return;
    const teamId = currentDetail.team.id;
    setSending(true);
    setChatError(null);
    setChatNotice(null);
    try {
      const result = await client.postAvatarTeamMessage(workspaceId, teamId, {
        content: chatDraft.trim(),
      });
      setDetail((previous) => {
        if (!previous || previous.team.id !== teamId) return previous;
        const knownTaskIds = new Set(previous.tasks.map((task) => task.id));
        const knownMessageIds = new Set(
          previous.messages.map((message) => message.id),
        );
        return {
          ...previous,
          messages: knownMessageIds.has(result.message.id)
            ? previous.messages
            : [...previous.messages, result.message],
          tasks: [
            ...result.delegatedTasks.filter((task) => !knownTaskIds.has(task.id)),
            ...previous.tasks,
          ],
        };
      });
      setChatDraft("");
      setChatNotice(
        t(
          "avatars.teams.messageSent",
          "Message sent. Delegated tasks: {{count}}.",
          { count: result.delegatedTasks.length },
        ),
      );
    } catch (failure) {
      setChatError(errorMessage(failure));
    } finally {
      setSending(false);
    }
  };

  // ── captain ──────────────────────────────────────────────────────────────
  const [actorId, setActorId] = useState("");
  const [captainTool, setCaptainTool] = useState<CaptainTool>("set_child_model");
  const [targetId, setTargetId] = useState("");
  const [payloadText, setPayloadText] = useState("");
  const [acting, setActing] = useState(false);
  const [captainError, setCaptainError] = useState<string | null>(null);
  const [captainPending, setCaptainPending] = useState<{
    approvalId: string;
    status: string;
    tool: CaptainTool;
    targetName: string;
  } | null>(null);
  const [fleet, setFleet] = useState<FleetAvatarDto[] | null>(null);
  const [fleetLoading, setFleetLoading] = useState(false);
  const [fleetError, setFleetError] = useState<string | null>(null);

  const captainCandidates = currentDetail
    ? currentDetail.members.filter(
        (member) =>
          member.memberRole === "captain" ||
          member.avatarId === currentDetail.team.leadAvatarId,
      )
    : [];
  const effectiveActorId = captainCandidates.some(
    (member) => member.avatarId === actorId,
  )
    ? actorId
    : (captainCandidates[0]?.avatarId ?? "");
  const targetCandidates = currentDetail
    ? currentDetail.members.filter(
        (member) => member.avatarId !== effectiveActorId,
      )
    : [];
  const effectiveTargetId = targetCandidates.some(
    (member) => member.avatarId === targetId,
  )
    ? targetId
    : (targetCandidates[0]?.avatarId ?? "");
  const targetName =
    targetCandidates.find((member) => member.avatarId === effectiveTargetId)
      ?.avatar.name ?? effectiveTargetId;
  const payloadRequired = captainTool !== "archive_child";
  const canAct =
    !acting &&
    effectiveActorId.length > 0 &&
    effectiveTargetId.length > 0 &&
    (!payloadRequired || payloadText.trim().length > 0);

  const nameForAvatar = (avatarId: string | null): string => {
    if (!avatarId) return t("avatars.teams.userSender", "Workspace user");
    return (
      currentDetail?.members.find((member) => member.avatarId === avatarId)
        ?.avatar.name ??
      avatars?.find((avatar) => avatar.id === avatarId)?.name ??
      avatarId
    );
  };

  const onListFleet = async (): Promise<void> => {
    if (!currentDetail || !effectiveActorId || fleetLoading) return;
    setFleetLoading(true);
    setFleetError(null);
    try {
      const result = await client.captainListFleet(
        workspaceId,
        currentDetail.team.id,
        { actorAvatarId: effectiveActorId },
      );
      setFleet(result.fleet);
    } catch (failure) {
      setFleet(null);
      setFleetError(errorMessage(failure));
    } finally {
      setFleetLoading(false);
    }
  };

  const onCaptainAct = async (event: FormEvent): Promise<void> => {
    event.preventDefault();
    if (!currentDetail || !canAct) return;
    setActing(true);
    setCaptainError(null);
    setCaptainPending(null);
    try {
      const payload =
        captainTool === "set_child_model"
          ? { model: payloadText.trim() }
          : captainTool === "set_child_instructions"
            ? { instructions: payloadText.trim() }
            : null;
      const result = await client.captainAct(workspaceId, currentDetail.team.id, {
        actorAvatarId: effectiveActorId,
        tool: captainTool,
        targetAvatarId: effectiveTargetId,
        payload,
      });
      setCaptainPending({
        approvalId: result.approvalId,
        status: result.status,
        tool: captainTool,
        targetName,
      });
      setPayloadText("");
    } catch (failure) {
      setCaptainError(errorMessage(failure));
    } finally {
      setActing(false);
    }
  };

  return (
    <div className={styles.stack} data-testid="avatar-teams-section">
      <header className={page.sectionHeader}>
        <div>
          <h2>{t("avatars.teams.title", "Teams")}</h2>
          <p>
            {t(
              "avatars.teams.hint",
              "Group workspace Avatars into teams, chat with @Name mentions that delegate tasks, and let a Captain request approval-gated changes. Nothing here changes an Avatar without approval.",
            )}
          </p>
        </div>
        <button
          className={page.secondaryButton}
          type="button"
          onClick={() => setTeamsReload((value) => value + 1)}
          disabled={teamsLoading}
        >
          <RefreshCw size={14} aria-hidden="true" />
          {t("avatars.teams.refresh", "Refresh teams")}
        </button>
      </header>

      {teamNotice ? (
        <p
          className={page.successBanner}
          role="status"
          data-testid="team-notice"
        >
          {teamNotice}
        </p>
      ) : null}

      <form
        className={page.formCard}
        onSubmit={(event) => void onCreateTeam(event)}
        data-testid="team-create-form"
      >
        <header>
          <div>
            <h3>{t("avatars.teams.createTitle", "Create team")}</h3>
            <p className={page.cardDescription}>
              {t(
                "avatars.teams.createHint",
                "Name the team, optionally describe it and pick a lead Avatar from this workspace. The lead joins the team with the captain role.",
              )}
            </p>
          </div>
        </header>
        <div className={page.formGrid}>
          <label htmlFor="team-create-name">
            {t("avatars.teams.name", "Team name")}
            <input
              id="team-create-name"
              value={teamName}
              onChange={(event) => setTeamName(event.target.value)}
              spellCheck={false}
            />
          </label>
          <label htmlFor="team-create-lead">
            {t("avatars.teams.lead", "Lead Avatar")}
            <select
              id="team-create-lead"
              value={teamLeadId}
              onChange={(event) => setTeamLeadId(event.target.value)}
              disabled={avatars === null || avatars.length === 0}
            >
              <option value="">
                {t("avatars.teams.noLead", "No lead Avatar")}
              </option>
              {(avatars ?? []).map((avatar) => (
                <option key={avatar.id} value={avatar.id}>
                  {avatar.name}
                </option>
              ))}
            </select>
          </label>
          <label className={page.wideField} htmlFor="team-create-description">
            {t("avatars.teams.description", "Description")}
            <input
              id="team-create-description"
              value={teamDescription}
              onChange={(event) => setTeamDescription(event.target.value)}
            />
          </label>
        </div>
        {createError ? (
          <p
            className={page.errorBanner}
            role="alert"
            data-testid="team-create-error"
          >
            {createError}
          </p>
        ) : null}
        <div className={page.formActions}>
          <button
            className={page.primaryButton}
            type="submit"
            disabled={creatingTeam || teamName.trim().length === 0}
          >
            {creatingTeam
              ? t("avatars.teams.creating", "Creating…")
              : t("avatars.teams.createSubmit", "Create team")}
          </button>
        </div>
      </form>

      {teamsError ? (
        <div
          className={panelStyles.emptyState}
          role="alert"
          data-testid="avatar-teams-error"
        >
          <h2>{t("avatars.teams.errorTitle", "Teams could not be read")}</h2>
          <p>
            {t(
              "avatars.teams.errorBody",
              "The last control-plane read failed and no teams are shown instead of an empty list. The exact error is quoted here.",
            )}
          </p>
          <p className={panelStyles.errorDetail}>{teamsError}</p>
          <button
            className={page.secondaryButton}
            type="button"
            onClick={() => setTeamsReload((value) => value + 1)}
          >
            <RefreshCw size={14} aria-hidden="true" />
            {t("avatars.retry", "Try again")}
          </button>
        </div>
      ) : teamsLoading && teams === null ? (
        <p
          className={styles.loadingState}
          role="status"
          data-testid="avatar-teams-loading"
        >
          {t("avatars.teams.loading", "Loading teams…")}
        </p>
      ) : teams && teams.length === 0 ? (
        <div
          className={panelStyles.emptyState}
          role="status"
          data-testid="avatar-teams-empty"
        >
          <h2>{t("avatars.teams.emptyTitle", "No Avatar teams yet")}</h2>
          <p>
            {t(
              "avatars.teams.emptyBody",
              "The control plane returned an empty team list. Use the form above to create the first team.",
            )}
          </p>
        </div>
      ) : teams ? (
        <div className={styles.teamsLayout}>
          <section
            className={`${styles.pane} ${styles.listPane}`}
            aria-labelledby="avatar-team-list-title"
          >
            <header className={page.sectionHeader}>
              <div>
                <h2 id="avatar-team-list-title">
                  {t("avatars.teams.listTitle", "Team list")}
                </h2>
                <p>
                  {t(
                    "avatars.teams.listHint",
                    "Select a team to inspect its members, group chat, tasks and Captain actions.",
                  )}
                </p>
              </div>
              <span>{teams.length}</span>
            </header>
            <ul
              className={styles.rosterList}
              aria-label={t("avatars.teams.listLabel", "Avatar teams")}
              data-testid="avatar-team-list"
            >
              {teams.map((team) => (
                <li key={team.id}>
                  <button
                    type="button"
                    className={styles.rosterItem}
                    aria-pressed={team.id === activeTeamId}
                    onClick={() => selectTeam(team.id)}
                  >
                    <span className={styles.rosterMain}>
                      <strong>{team.name}</strong>
                      {team.description ? (
                        <span className={styles.rosterMeta}>
                          {team.description}
                        </span>
                      ) : null}
                      <span className={styles.rosterMeta}>
                        {t("avatars.teams.memberCount", "Members: {{count}}", {
                          count: team.memberCount,
                        })}
                      </span>
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          </section>

          <section
            className={styles.pane}
            aria-labelledby="team-detail-title"
            data-testid="team-detail"
          >
            {detailError ? (
              <div
                className={panelStyles.emptyState}
                role="alert"
                data-testid="team-detail-error"
              >
                <h3>{t("avatars.teams.detailErrorTitle", "Team detail could not be read")}</h3>
                <p className={panelStyles.errorDetail}>{detailError}</p>
                <button
                  className={page.secondaryButton}
                  type="button"
                  onClick={() => setDetailReload((value) => value + 1)}
                >
                  <RefreshCw size={14} aria-hidden="true" />
                  {t("avatars.retry", "Try again")}
                </button>
              </div>
            ) : detailLoading && !currentDetail ? (
              <p role="status" data-testid="team-detail-loading">
                {t("avatars.teams.detailLoading", "Loading team…")}
              </p>
            ) : currentDetail ? (
              <>
                <header className={page.sectionHeader}>
                  <div>
                    <p className={page.eyebrow}>
                      {t("avatars.teams.detailEyebrow", "Selected team")}
                    </p>
                    <h2 id="team-detail-title">{currentDetail.team.name}</h2>
                    {currentDetail.team.description ? (
                      <p>{currentDetail.team.description}</p>
                    ) : null}
                  </div>
                  <span>
                    {t("avatars.teams.memberCount", "Members: {{count}}", {
                      count: currentDetail.members.length,
                    })}
                  </span>
                </header>

                <section
                  className={styles.subsection}
                  aria-labelledby="team-members-title"
                >
                  <header className={page.sectionHeader}>
                    <div>
                      <h3 id="team-members-title">
                        {t("avatars.teams.members", "Members")}
                      </h3>
                      <p>
                        {t(
                          "avatars.teams.membersHint",
                          "Team members with their role. Captains and the team lead can request Captain actions.",
                        )}
                      </p>
                    </div>
                  </header>
                  {currentDetail.members.length === 0 ? (
                    <p className={page.note}>
                      {t("avatars.teams.noMembers", "No members on this team yet.")}
                    </p>
                  ) : (
                    <ul
                      className={styles.plainList}
                      aria-label={t("avatars.teams.membersLabel", "Team members")}
                      data-testid="team-members"
                    >
                      {currentDetail.members.map((member) => (
                        <li key={member.avatarId} className={styles.itemCard}>
                          <div className={styles.itemHead}>
                            <strong>{member.avatar.name}</strong>
                            <span className={panelStyles.chip}>
                              {t(
                                `avatars.teams.memberRole.${member.memberRole}`,
                                MEMBER_ROLE_LABEL[member.memberRole] ?? member.memberRole,
                              )}
                            </span>
                          </div>
                          <p className={styles.itemMeta}>
                            {t(
                              "avatars.teams.memberMeta",
                              "{{role}} · Model: {{model}}",
                              {
                                role: member.avatar.role || "—",
                                model: member.avatar.model || "—",
                              },
                            )}
                          </p>
                          <div className={styles.itemActions}>
                            <button
                              className={styles.dangerButton}
                              type="button"
                              onClick={() => void onRemoveMember(member)}
                              disabled={memberBusy !== null}
                              aria-label={t(
                                "avatars.teams.removeMemberLabel",
                                "Remove {{name}}",
                                { name: member.avatar.name },
                              )}
                            >
                              <Trash2 size={14} aria-hidden="true" />
                              {memberBusy === `remove:${member.avatarId}`
                                ? t("avatars.teams.removing", "Removing…")
                                : t("avatars.teams.removeMember", "Remove")}
                            </button>
                          </div>
                        </li>
                      ))}
                    </ul>
                  )}
                  {avatarsError ? (
                    <div className={page.note} role="alert">
                      {t(
                        "avatars.teams.avatarsError",
                        "Workspace Avatars could not be loaded ({{detail}}), so the add-member picker is empty.",
                        { detail: avatarsError },
                      )}{" "}
                      <button
                        className={page.secondaryButton}
                        type="button"
                        onClick={onRetryAvatars}
                      >
                        <RefreshCw size={14} aria-hidden="true" />
                        {t("avatars.retry", "Try again")}
                      </button>
                    </div>
                  ) : addableAvatars.length > 0 ? (
                    <form
                      className={styles.panelForm}
                      onSubmit={(event) => void onAddMember(event)}
                    >
                      <div className={page.formGrid}>
                        <label htmlFor="team-add-member">
                          {t("avatars.teams.addMemberLabel", "Avatar to add")}
                          <select
                            id="team-add-member"
                            value={effectiveAddMemberId}
                            onChange={(event) => setAddMemberId(event.target.value)}
                          >
                            <option value="">
                              {t("avatars.teams.addMemberPlaceholder", "Select an Avatar")}
                            </option>
                            {addableAvatars.map((avatar) => (
                              <option key={avatar.id} value={avatar.id}>
                                {avatar.name}
                              </option>
                            ))}
                          </select>
                        </label>
                      </div>
                      <div className={page.formActions}>
                        <button
                          className={page.secondaryButton}
                          type="submit"
                          disabled={memberBusy !== null || effectiveAddMemberId.length === 0}
                        >
                          {memberBusy === "add"
                            ? t("avatars.teams.adding", "Adding…")
                            : t("avatars.teams.addMember", "Add member")}
                        </button>
                      </div>
                    </form>
                  ) : avatarsLoading ? (
                    <p className={page.note} role="status">
                      {t("avatars.teams.avatarsLoading", "Loading workspace Avatars…")}
                    </p>
                  ) : (
                    <p className={page.note}>
                      {t(
                        "avatars.teams.noAddable",
                        "No workspace Avatars are available to add: every loaded Avatar is already on this team, or none exist yet.",
                      )}
                    </p>
                  )}
                  {memberError ? (
                    <p
                      className={page.errorBanner}
                      role="alert"
                      data-testid="team-member-error"
                    >
                      {memberError}
                    </p>
                  ) : null}
                  {memberNotice ? (
                    <p
                      className={page.successBanner}
                      role="status"
                      data-testid="team-member-notice"
                    >
                      {memberNotice}
                    </p>
                  ) : null}
                </section>

                <section
                  className={styles.subsection}
                  aria-labelledby="team-chat-title"
                >
                  <header className={page.sectionHeader}>
                    <div>
                      <h3 id="team-chat-title">
                        {t("avatars.teams.chat", "Group chat")}
                      </h3>
                      <p>
                        {t(
                          "avatars.teams.chatHint",
                          "Messages sent here appear for the team. Mentioning @Name delegates a queued task to that member.",
                        )}
                      </p>
                    </div>
                  </header>
                  {currentDetail.messages.length === 0 ? (
                    <p className={page.note}>
                      {t("avatars.teams.noMessages", "No messages yet.")}
                    </p>
                  ) : (
                    <ul
                      className={styles.plainList}
                      aria-label={t("avatars.teams.messagesLabel", "Team messages")}
                      data-testid="team-messages"
                    >
                      {currentDetail.messages.map((message) => (
                        <li key={message.id} className={styles.chatItem}>
                          <div className={styles.itemHead}>
                            <strong>
                              {message.senderAvatarId
                                ? nameForAvatar(message.senderAvatarId)
                                : t("avatars.teams.userSender", "Workspace user")}
                            </strong>
                            {message.createdAt ? (
                              <time
                                dateTime={message.createdAt}
                                className={styles.itemMeta}
                              >
                                {formatWhen(message.createdAt)}
                              </time>
                            ) : null}
                          </div>
                          <p className={styles.chatContent}>{message.content}</p>
                          {message.mentions.length > 0 ? (
                            <p className={styles.itemMeta}>
                              {t("avatars.teams.mentions", "Mentions: {{names}}", {
                                names: message.mentions
                                  .map((mention) => `@${mention.name}`)
                                  .join(", "),
                              })}
                            </p>
                          ) : null}
                        </li>
                      ))}
                    </ul>
                  )}
                  <form
                    className={styles.panelForm}
                    onSubmit={(event) => void onSendMessage(event)}
                  >
                    <div className={page.formGrid}>
                      <label className={page.wideField} htmlFor="team-chat-message">
                        {t("avatars.teams.messageLabel", "Message")}
                        <textarea
                          id="team-chat-message"
                          rows={3}
                          value={chatDraft}
                          onChange={(event) => setChatDraft(event.target.value)}
                        />
                      </label>
                    </div>
                    {chatError ? (
                      <p
                        className={page.errorBanner}
                        role="alert"
                        data-testid="team-chat-error"
                      >
                        {chatError}
                      </p>
                    ) : null}
                    {chatNotice ? (
                      <p
                        className={page.successBanner}
                        role="status"
                        data-testid="team-chat-notice"
                      >
                        {chatNotice}
                      </p>
                    ) : null}
                    <div className={page.formActions}>
                      <button
                        className={page.primaryButton}
                        type="submit"
                        disabled={sending || chatDraft.trim().length === 0}
                      >
                        <Send size={14} aria-hidden="true" />
                        {sending
                          ? t("avatars.teams.sending", "Sending…")
                          : t("avatars.teams.send", "Send")}
                      </button>
                    </div>
                  </form>
                </section>

                <section
                  className={styles.subsection}
                  aria-labelledby="team-tasks-title"
                >
                  <header className={page.sectionHeader}>
                    <div>
                      <h3 id="team-tasks-title">
                        {t("avatars.teams.tasks", "Tasks")}
                      </h3>
                      <p>
                        {t(
                          "avatars.teams.tasksHint",
                          "Delegated and team tasks with their current status.",
                        )}
                      </p>
                    </div>
                  </header>
                  {currentDetail.tasks.length === 0 ? (
                    <p className={page.note}>
                      {t("avatars.teams.noTasks", "No tasks for this team yet.")}
                    </p>
                  ) : (
                    <ul
                      className={styles.plainList}
                      aria-label={t("avatars.teams.tasksLabel", "Team tasks")}
                      data-testid="team-tasks"
                    >
                      {currentDetail.tasks.map((task) => (
                        <li key={task.id} className={styles.itemCard}>
                          <div className={styles.itemHead}>
                            <strong>{task.title}</strong>
                            <span className={panelStyles.chip} data-state={task.status}>
                              {t(
                                `avatars.teams.taskStatus.${task.status}`,
                                TASK_STATUS_LABEL[task.status] ?? task.status,
                              )}
                            </span>
                          </div>
                          <p className={styles.itemMeta}>
                            {task.avatarId
                              ? t(
                                  "avatars.teams.taskAssignee",
                                  "Assigned to {{name}}",
                                  { name: nameForAvatar(task.avatarId) },
                                )
                              : t("avatars.teams.taskUnassigned", "Unassigned")}
                          </p>
                        </li>
                      ))}
                    </ul>
                  )}
                </section>

                <section
                  className={styles.subsection}
                  aria-labelledby="team-captain-title"
                >
                  <header className={page.sectionHeader}>
                    <div>
                      <h3 id="team-captain-title">
                        {t("avatars.teams.captain", "Captain")}
                      </h3>
                      <p>
                        {t(
                          "avatars.teams.captainHint",
                          "Captain tools open a pending approval. The target Avatar is not changed until an approver decides.",
                        )}
                      </p>
                    </div>
                  </header>
                  {captainCandidates.length === 0 ? (
                    <p className={page.note} data-testid="captain-none">
                      {t(
                        "avatars.teams.noCaptain",
                        "No team member has the captain role or is the team lead, so Captain actions are unavailable for this team.",
                      )}
                    </p>
                  ) : (
                    <>
                      <div className={styles.inlineRow}>
                        <label htmlFor="captain-actor">
                          {t("avatars.teams.captainActor", "Captain actor")}
                          <select
                            id="captain-actor"
                            value={effectiveActorId}
                            onChange={(event) => {
                              setActorId(event.target.value);
                              setCaptainPending(null);
                              setFleet(null);
                              setFleetError(null);
                            }}
                          >
                            {captainCandidates.map((member) => (
                              <option key={member.avatarId} value={member.avatarId}>
                                {member.avatar.name}
                              </option>
                            ))}
                          </select>
                        </label>
                        <button
                          className={page.secondaryButton}
                          type="button"
                          onClick={() => void onListFleet()}
                          disabled={fleetLoading}
                        >
                          <RefreshCw size={14} aria-hidden="true" />
                          {fleetLoading
                            ? t("avatars.teams.fleetLoading", "Listing fleet…")
                            : t("avatars.teams.listFleet", "List fleet")}
                        </button>
                      </div>
                      {fleetError ? (
                        <p
                          className={page.errorBanner}
                          role="alert"
                          data-testid="captain-fleet-error"
                        >
                          {fleetError}
                        </p>
                      ) : null}
                      {fleet ? (
                        fleet.length === 0 ? (
                          <p className={page.note}>
                            {t(
                              "avatars.teams.fleetEmpty",
                              "The fleet read returned no Avatars.",
                            )}
                          </p>
                        ) : (
                          <ul
                            className={styles.plainList}
                            aria-label={t("avatars.teams.fleetLabel", "Captain fleet")}
                            data-testid="captain-fleet"
                          >
                            {fleet.map((entry) => (
                              <li key={entry.id} className={styles.itemCard}>
                                <div className={styles.itemHead}>
                                  <strong>{entry.name}</strong>
                                  <span className={panelStyles.chip}>
                                    {entry.status || "—"}
                                  </span>
                                </div>
                                <p className={styles.itemMeta}>
                                  {t(
                                    "avatars.teams.fleetMeta",
                                    "{{role}} · Model: {{model}} · Instructions: v{{version}}",
                                    {
                                      role: entry.role || "—",
                                      model: entry.model || "—",
                                      version: entry.instructionsVersion,
                                    },
                                  )}
                                </p>
                              </li>
                            ))}
                          </ul>
                        )
                      ) : null}

                      <form
                        className={styles.panelForm}
                        onSubmit={(event) => void onCaptainAct(event)}
                        data-testid="captain-act-form"
                      >
                        <div className={page.formGrid}>
                          <label htmlFor="captain-tool">
                            {t("avatars.teams.captainTool", "Captain tool")}
                            <select
                              id="captain-tool"
                              value={captainTool}
                              onChange={(event) => {
                                setCaptainTool(event.target.value as CaptainTool);
                                setCaptainPending(null);
                              }}
                            >
                              {CAPTAIN_TOOLS.map((tool) => (
                                <option key={tool} value={tool}>
                                  {t(
                                    `avatars.teams.tool.${tool}`,
                                    CAPTAIN_TOOL_LABEL[tool],
                                  )}
                                </option>
                              ))}
                            </select>
                          </label>
                          <label htmlFor="captain-target">
                            {t("avatars.teams.captainTarget", "Target Avatar")}
                            <select
                              id="captain-target"
                              value={effectiveTargetId}
                              onChange={(event) => {
                                setTargetId(event.target.value);
                                setCaptainPending(null);
                              }}
                              disabled={targetCandidates.length === 0}
                            >
                              {targetCandidates.length === 0 ? (
                                <option value="">
                                  {t(
                                    "avatars.teams.noTargets",
                                    "No other member on this team",
                                  )}
                                </option>
                              ) : (
                                targetCandidates.map((member) => (
                                  <option key={member.avatarId} value={member.avatarId}>
                                    {member.avatar.name}
                                  </option>
                                ))
                              )}
                            </select>
                          </label>
                          <label className={page.wideField} htmlFor="captain-payload">
                            {t("avatars.teams.captainPayload", "Payload")}
                            <input
                              id="captain-payload"
                              aria-label={t("avatars.teams.captainPayload", "Payload")}
                              value={payloadText}
                              onChange={(event) => {
                                setPayloadText(event.target.value);
                                setCaptainPending(null);
                              }}
                              disabled={!payloadRequired}
                              placeholder={
                                captainTool === "set_child_instructions"
                                  ? t(
                                      "avatars.teams.payloadInstructions",
                                      "New instructions for the target Avatar",
                                    )
                                  : captainTool === "set_child_model"
                                    ? t(
                                        "avatars.teams.payloadModel",
                                        "Model id for the target Avatar",
                                      )
                                    : t(
                                        "avatars.teams.payloadNone",
                                        "Not used by archive_child",
                                      )
                              }
                              spellCheck={false}
                            />
                            <small>
                              {payloadRequired
                                ? t(
                                    "avatars.teams.payloadHint",
                                    "Model id for set_child_model, instructions text for set_child_instructions.",
                                  )
                                : t(
                                    "avatars.teams.payloadArchiveHint",
                                    "archive_child takes no payload.",
                                  )}
                            </small>
                          </label>
                        </div>
                        {captainError ? (
                          <p
                            className={page.errorBanner}
                            role="alert"
                            data-testid="captain-act-error"
                          >
                            {captainError}
                          </p>
                        ) : null}
                        {captainPending ? (
                          <p
                            className={styles.pendingNotice}
                            role="status"
                            data-testid="captain-approval-notice"
                          >
                            {t(
                              "avatars.teams.pendingApproval",
                              "Pending approval {{approvalId}} ({{status}}): {{tool}} on {{target}} is waiting for an approver and has not changed the Avatar.",
                              {
                                approvalId: captainPending.approvalId,
                                status: captainPending.status,
                                tool: captainPending.tool,
                                target: captainPending.targetName,
                              },
                            )}
                          </p>
                        ) : null}
                        <div className={page.formActions}>
                          <button
                            className={page.primaryButton}
                            type="submit"
                            disabled={!canAct}
                          >
                            {acting
                              ? t("avatars.teams.requesting", "Requesting…")
                              : t("avatars.teams.requestAction", "Submit Captain action")}
                          </button>
                        </div>
                      </form>
                    </>
                  )}
                </section>
              </>
            ) : null}
          </section>
        </div>
      ) : null}
    </div>
  );
}
