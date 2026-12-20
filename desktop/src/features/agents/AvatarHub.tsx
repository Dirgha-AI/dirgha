/**
 * Avatar hub (desktop, Wave 3) — per-Avatar memory, computers, bound
 * automations (routines) and usage accounting, all read from and written to
 * the workspace control-plane API.
 *
 * Only real DTO fields are rendered. A failed read is quoted in `role="alert"`
 * with a retry, an empty list is an honest `role="status"`/note, and a refused
 * usage charge (HTTP 409 budget exceeded) is stated in `role="alert"` without
 * changing the shown budget.
 */

import { RefreshCw, Trash2 } from "lucide-react";
import { useEffect, useState, type FormEvent } from "react";
import { useTranslation } from "react-i18next";

import type { ControlPlaneClient } from "../controlplane/controlPlaneClient";
import {
  AVATAR_COMPUTER_KINDS,
  AVATAR_MEMORY_CATEGORIES,
  type AutomationDto,
  type AvatarComputerDto,
  type AvatarComputerKind,
  type AvatarComputerStatus,
  type AvatarDto,
  type AvatarMemoryCategory,
  type AvatarMemoryDto,
} from "../controlplane/controlPlaneContract";
import page from "../management/ManagementWorkspace.module.css";
import panelStyles from "./AgentPanel.module.css";
import styles from "./AvatarsPage.module.css";

const COMPUTER_STATUS_LABEL: Record<AvatarComputerStatus, string> = {
  offline: "Offline",
  ready: "Ready",
  busy: "Busy",
  takeover: "Takeover",
  online: "Online",
  revoked: "Revoked",
};

const COMPUTER_KIND_LABEL: Record<AvatarComputerKind, string> = {
  worktree: "Worktree",
  local: "Local",
  docker: "Docker",
  remote: "Remote",
  laptop: "Laptop",
  workstation: "Workstation",
  server: "Server",
  gpu: "GPU",
  robot: "Robot",
};

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function formatCents(cents: number): string {
  return `$${(cents / 100).toFixed(2)}`;
}

function formatWhen(value: string): string {
  if (!value) return "—";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString();
}

export interface AvatarHubProps {
  client: ControlPlaneClient;
  workspaceId: string;
  avatars: AvatarDto[] | null;
  selected: AvatarDto | null;
  loading: boolean;
  error: string | null;
  onRetry(): void;
  onSelect(avatarId: string): void;
  refreshToken: number;
}

export function AvatarHub({
  client,
  workspaceId,
  avatars,
  selected,
  loading,
  error,
  onRetry,
  onSelect,
  refreshToken,
}: AvatarHubProps) {
  const { t } = useTranslation();

  return (
    <div className={styles.stack} data-testid="avatar-hub">
      <header className={page.sectionHeader}>
        <div>
          <h2>{t("avatars.hub.title", "Avatar hub")}</h2>
          <p>
            {t(
              "avatars.hub.hint",
              "Memory, computers, routines and usage for the selected Avatar, read from and written to the control plane.",
            )}
          </p>
        </div>
      </header>

      {error ? (
        <div
          className={panelStyles.emptyState}
          role="alert"
          data-testid="avatar-hub-error"
        >
          <h2>{t("avatars.hub.errorTitle", "Workspace Avatars could not be read")}</h2>
          <p>
            {t(
              "avatars.hub.errorBody",
              "The hub needs the workspace Avatar roster and that read failed. The exact error is quoted here.",
            )}
          </p>
          <p className={panelStyles.errorDetail}>{error}</p>
          <button
            className={page.secondaryButton}
            type="button"
            onClick={onRetry}
          >
            <RefreshCw size={14} aria-hidden="true" />
            {t("avatars.retry", "Try again")}
          </button>
        </div>
      ) : loading && avatars === null ? (
        <p
          className={styles.loadingState}
          role="status"
          data-testid="avatar-hub-loading"
        >
          {t("avatars.hub.loading", "Loading workspace Avatars…")}
        </p>
      ) : !selected ? (
        <div
          className={panelStyles.emptyState}
          role="status"
          data-testid="avatar-hub-empty"
        >
          <h2>{t("avatars.hub.emptyTitle", "No Avatars in this workspace yet")}</h2>
          <p>
            {t(
              "avatars.hub.emptyBody",
              "Create an Avatar in the Roster tab first; the hub then shows that Avatar's memory, computers, routines and usage.",
            )}
          </p>
        </div>
      ) : (
        <>
          <div className={styles.hubSelector}>
            <label htmlFor="hub-avatar-select">
              {t("avatars.hub.avatar", "Avatar")}
              <select
                id="hub-avatar-select"
                value={selected.id}
                onChange={(event) => onSelect(event.target.value)}
              >
                {(avatars ?? []).map((avatar) => (
                  <option key={avatar.id} value={avatar.id}>
                    {avatar.name}
                  </option>
                ))}
              </select>
            </label>
            <p className={styles.fieldHint}>
              {t(
                "avatars.hub.selectedHint",
                "Showing memory, computers, routines and usage for {{name}}.",
                { name: selected.name },
              )}
            </p>
          </div>
          <div className={styles.hubGrid}>
            <AvatarMemorySection
              key={`memory-${selected.id}`}
              client={client}
              workspaceId={workspaceId}
              avatarId={selected.id}
              refreshToken={refreshToken}
            />
            <AvatarComputerSection
              key={`computers-${selected.id}`}
              client={client}
              workspaceId={workspaceId}
              avatarId={selected.id}
              refreshToken={refreshToken}
            />
            <AvatarRoutinesSection
              key={`routines-${selected.id}`}
              client={client}
              workspaceId={workspaceId}
              avatarId={selected.id}
              refreshToken={refreshToken}
            />
            <AvatarUsageSection
              key={`usage-${selected.id}`}
              client={client}
              workspaceId={workspaceId}
              avatar={selected}
            />
          </div>
        </>
      )}
    </div>
  );
}

function AvatarMemorySection({
  client,
  workspaceId,
  avatarId,
  refreshToken,
}: {
  client: ControlPlaneClient;
  workspaceId: string;
  avatarId: string;
  refreshToken: number;
}) {
  const { t } = useTranslation();
  const [memories, setMemories] = useState<AvatarMemoryDto[] | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [reload, setReload] = useState(0);

  const [content, setContent] = useState("");
  const [category, setCategory] = useState<AvatarMemoryCategory>("fact");
  const [pinned, setPinned] = useState(false);
  const [saving, setSaving] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [deleteBusyId, setDeleteBusyId] = useState<string | null>(null);
  const [itemError, setItemError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    const controller = new AbortController();
    setLoading(true);
    setError(null);
    void client
      .listAvatarMemories(workspaceId, avatarId, controller.signal)
      .then((result) => {
        if (cancelled) return;
        setMemories(result.memories);
        setError(null);
      })
      .catch((failure: unknown) => {
        if (cancelled) return;
        setMemories(null);
        setError(errorMessage(failure));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [client, workspaceId, avatarId, reload, refreshToken]);

  const onAddMemory = async (event: FormEvent): Promise<void> => {
    event.preventDefault();
    if (!content.trim() || saving) return;
    setSaving(true);
    setFormError(null);
    setItemError(null);
    setNotice(null);
    try {
      const result = await client.createAvatarMemory(workspaceId, avatarId, {
        content: content.trim(),
        category,
        ...(pinned ? { pinned: true } : {}),
      });
      setMemories((previous) => {
        const list = previous ?? [];
        return list.some((memory) => memory.id === result.memory.id)
          ? list.map((memory) =>
              memory.id === result.memory.id ? result.memory : memory,
            )
          : [result.memory, ...list];
      });
      setNotice(
        result.created
          ? t("avatars.hub.memoryAdded", "Memory added.")
          : t(
              "avatars.hub.memoryExists",
              "This memory already exists for this Avatar; the existing entry is shown.",
            ),
      );
      setContent("");
      setPinned(false);
    } catch (failure) {
      setFormError(errorMessage(failure));
    } finally {
      setSaving(false);
    }
  };

  const onDeleteMemory = async (memory: AvatarMemoryDto): Promise<void> => {
    if (deleteBusyId !== null) return;
    setDeleteBusyId(memory.id);
    setItemError(null);
    setNotice(null);
    try {
      await client.deleteAvatarMemory(workspaceId, avatarId, memory.id);
      setMemories((previous) =>
        (previous ?? []).filter((entry) => entry.id !== memory.id),
      );
      setNotice(t("avatars.hub.memoryDeleted", "Memory deleted."));
    } catch (failure) {
      setItemError(errorMessage(failure));
    } finally {
      setDeleteBusyId(null);
    }
  };

  return (
    <section
      className={styles.hubSection}
      aria-labelledby="avatar-memory-title"
      data-testid="avatar-memory-section"
    >
      <header className={page.sectionHeader}>
        <div>
          <h3 id="avatar-memory-title">{t("avatars.hub.memory", "Memory")}</h3>
          <p>
            {t(
              "avatars.hub.memoryHint",
              "Durable memory entries owned by this Avatar. Pinned entries are marked.",
            )}
          </p>
        </div>
      </header>

      {error ? (
        <div
          role="alert"
          data-testid="avatar-memory-error"
          className={styles.sectionError}
        >
          <p className={panelStyles.errorDetail}>{error}</p>
          <button
            className={page.secondaryButton}
            type="button"
            onClick={() => setReload((value) => value + 1)}
          >
            <RefreshCw size={14} aria-hidden="true" />
            {t("avatars.retry", "Try again")}
          </button>
        </div>
      ) : loading && memories === null ? (
        <p role="status" data-testid="avatar-memory-loading">
          {t("avatars.hub.memoryLoading", "Loading memory…")}
        </p>
      ) : memories && memories.length === 0 ? (
        <p
          className={page.note}
          role="status"
          data-testid="avatar-memory-empty"
        >
          {t("avatars.hub.memoryEmpty", "No memory recorded for this Avatar yet.")}
        </p>
      ) : memories ? (
        <ul
          className={styles.plainList}
          aria-label={t("avatars.hub.memoryListLabel", "Avatar memory")}
          data-testid="avatar-memory-list"
        >
          {memories.map((memory) => (
            <li
              key={memory.id}
              className={styles.itemCard}
              data-testid={`avatar-memory-item-${memory.id}`}
            >
              <div className={styles.itemHead}>
                <span className={styles.itemTitle}>{memory.content}</span>
                <span className={panelStyles.chip}>{memory.category}</span>
              </div>
              <div className={styles.itemHead}>
                {memory.pinned ? (
                  <span className={panelStyles.chip} data-state="working">
                    {t("avatars.hub.pinned", "Pinned")}
                  </span>
                ) : (
                  <span className={styles.itemMeta}>
                    {t("avatars.hub.notPinned", "Not pinned")}
                  </span>
                )}
                <button
                  className={styles.dangerButton}
                  type="button"
                  onClick={() => void onDeleteMemory(memory)}
                  disabled={deleteBusyId !== null}
                  aria-label={t("avatars.hub.deleteMemoryLabel", "Delete memory {{id}}", {
                    id: memory.id,
                  })}
                >
                  <Trash2 size={14} aria-hidden="true" />
                  {deleteBusyId === memory.id
                    ? t("avatars.hub.deleting", "Deleting…")
                    : t("avatars.hub.delete", "Delete")}
                </button>
              </div>
            </li>
          ))}
        </ul>
      ) : null}

      {formError ? (
        <p
          className={page.errorBanner}
          role="alert"
          data-testid="avatar-memory-form-error"
        >
          {formError}
        </p>
      ) : null}
      {itemError ? (
        <p
          className={page.errorBanner}
          role="alert"
          data-testid="avatar-memory-item-error"
        >
          {itemError}
        </p>
      ) : null}
      {notice ? (
        <p
          className={page.successBanner}
          role="status"
          data-testid="avatar-memory-notice"
        >
          {notice}
        </p>
      ) : null}

      <form
        className={styles.panelForm}
        onSubmit={(event) => void onAddMemory(event)}
        data-testid="avatar-memory-form"
      >
        <div className={page.formGrid}>
          <label className={page.wideField} htmlFor="avatar-memory-content">
            {t("avatars.hub.memoryContent", "Memory content")}
            <textarea
              id="avatar-memory-content"
              rows={3}
              value={content}
              onChange={(event) => setContent(event.target.value)}
            />
          </label>
          <label htmlFor="avatar-memory-category">
            {t("avatars.hub.memoryCategory", "Category")}
            <select
              id="avatar-memory-category"
              value={category}
              onChange={(event) =>
                setCategory(event.target.value as AvatarMemoryCategory)
              }
            >
              {AVATAR_MEMORY_CATEGORIES.map((entry) => (
                <option key={entry} value={entry}>
                  {entry}
                </option>
              ))}
            </select>
          </label>
          <label className={page.checkboxField} htmlFor="avatar-memory-pinned">
            <input
              id="avatar-memory-pinned"
              type="checkbox"
              checked={pinned}
              onChange={(event) => setPinned(event.target.checked)}
            />
            {t("avatars.hub.memoryPin", "Pin this memory")}
          </label>
        </div>
        <div className={page.formActions}>
          <button
            className={page.primaryButton}
            type="submit"
            disabled={saving || content.trim().length === 0}
          >
            {saving
              ? t("avatars.hub.memoryAdding", "Adding…")
              : t("avatars.hub.memoryAdd", "Add memory")}
          </button>
        </div>
      </form>
    </section>
  );
}

function AvatarComputerSection({
  client,
  workspaceId,
  avatarId,
  refreshToken,
}: {
  client: ControlPlaneClient;
  workspaceId: string;
  avatarId: string;
  refreshToken: number;
}) {
  const { t } = useTranslation();
  const [computers, setComputers] = useState<AvatarComputerDto[] | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [reload, setReload] = useState(0);

  const [label, setLabel] = useState("");
  const [kind, setKind] = useState<AvatarComputerKind>("worktree");
  const [rootPath, setRootPath] = useState("");
  const [registering, setRegistering] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [itemError, setItemError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    const controller = new AbortController();
    setLoading(true);
    setError(null);
    void client
      .listAvatarComputers(workspaceId, avatarId, controller.signal)
      .then((result) => {
        if (cancelled) return;
        setComputers(result.computers);
        setError(null);
      })
      .catch((failure: unknown) => {
        if (cancelled) return;
        setComputers(null);
        setError(errorMessage(failure));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [client, workspaceId, avatarId, reload, refreshToken]);

  const replaceComputer = (updated: AvatarComputerDto): void => {
    setComputers((previous) =>
      (previous ?? []).map((computer) =>
        computer.id === updated.id ? updated : computer,
      ),
    );
  };

  const onRegister = async (event: FormEvent): Promise<void> => {
    event.preventDefault();
    if (!label.trim() || registering) return;
    setRegistering(true);
    setFormError(null);
    setItemError(null);
    setNotice(null);
    try {
      const computer = await client.createAvatarComputer(workspaceId, avatarId, {
        label: label.trim(),
        kind,
        ...(rootPath.trim().length > 0 ? { rootPath: rootPath.trim() } : {}),
      });
      setComputers((previous) => [...(previous ?? []), computer]);
      setNotice(
        t("avatars.hub.computerRegistered", "Registered {{label}}.", {
          label: computer.label,
        }),
      );
      setLabel("");
      setKind("worktree");
      setRootPath("");
    } catch (failure) {
      setFormError(errorMessage(failure));
    } finally {
      setRegistering(false);
    }
  };

  const onHeartbeat = async (computer: AvatarComputerDto): Promise<void> => {
    if (busy !== null) return;
    setBusy(`heartbeat:${computer.id}`);
    setItemError(null);
    setNotice(null);
    try {
      const updated = await client.heartbeatAvatarComputer(
        workspaceId,
        avatarId,
        computer.id,
        { status: "ready" },
      );
      replaceComputer(updated);
      setNotice(
        t("avatars.hub.heartbeatRecorded", "Heartbeat recorded for {{label}}.", {
          label: updated.label,
        }),
      );
    } catch (failure) {
      setItemError(errorMessage(failure));
    } finally {
      setBusy(null);
    }
  };

  const onTakeover = async (computer: AvatarComputerDto): Promise<void> => {
    if (busy !== null) return;
    setBusy(`takeover:${computer.id}`);
    setItemError(null);
    setNotice(null);
    try {
      const updated = await client.takeoverAvatarComputer(
        workspaceId,
        avatarId,
        computer.id,
      );
      replaceComputer(updated);
      setNotice(
        t("avatars.hub.takeoverDone", "Human takeover recorded for {{label}}.", {
          label: updated.label,
        }),
      );
    } catch (failure) {
      setItemError(errorMessage(failure));
    } finally {
      setBusy(null);
    }
  };

  const onRelease = async (computer: AvatarComputerDto): Promise<void> => {
    if (busy !== null) return;
    setBusy(`release:${computer.id}`);
    setItemError(null);
    setNotice(null);
    try {
      const updated = await client.releaseAvatarComputer(
        workspaceId,
        avatarId,
        computer.id,
      );
      replaceComputer(updated);
      setNotice(
        t("avatars.hub.releaseDone", "{{label}} released back to the Avatar.", {
          label: updated.label,
        }),
      );
    } catch (failure) {
      setItemError(errorMessage(failure));
    } finally {
      setBusy(null);
    }
  };

  const onDeleteComputer = async (computer: AvatarComputerDto): Promise<void> => {
    if (busy !== null) return;
    setBusy(`delete:${computer.id}`);
    setItemError(null);
    setNotice(null);
    try {
      await client.deleteAvatarComputer(workspaceId, avatarId, computer.id);
      setComputers((previous) =>
        (previous ?? []).filter((entry) => entry.id !== computer.id),
      );
      setNotice(
        t("avatars.hub.computerDeleted", "Deleted {{label}}.", {
          label: computer.label,
        }),
      );
    } catch (failure) {
      setItemError(errorMessage(failure));
    } finally {
      setBusy(null);
    }
  };

  return (
    <section
      className={styles.hubSection}
      aria-labelledby="avatar-computer-title"
      data-testid="avatar-computer-section"
    >
      <header className={page.sectionHeader}>
        <div>
          <h3 id="avatar-computer-title">{t("avatars.hub.computers", "Computers")}</h3>
          <p>
            {t(
              "avatars.hub.computersHint",
              "Computers registered to this Avatar with liveness, human takeover and release.",
            )}
          </p>
        </div>
      </header>

      {error ? (
        <div
          role="alert"
          data-testid="avatar-computer-error"
          className={styles.sectionError}
        >
          <p className={panelStyles.errorDetail}>{error}</p>
          <button
            className={page.secondaryButton}
            type="button"
            onClick={() => setReload((value) => value + 1)}
          >
            <RefreshCw size={14} aria-hidden="true" />
            {t("avatars.retry", "Try again")}
          </button>
        </div>
      ) : loading && computers === null ? (
        <p role="status" data-testid="avatar-computer-loading">
          {t("avatars.hub.computersLoading", "Loading computers…")}
        </p>
      ) : computers && computers.length === 0 ? (
        <p
          className={page.note}
          role="status"
          data-testid="avatar-computer-empty"
        >
          {t(
            "avatars.hub.computersEmpty",
            "No computers registered for this Avatar yet.",
          )}
        </p>
      ) : computers ? (
        <ul
          className={styles.plainList}
          aria-label={t("avatars.hub.computersLabel", "Avatar computers")}
          data-testid="avatar-computer-list"
        >
          {computers.map((computer) => (
            <li
              key={computer.id}
              className={styles.itemCard}
              data-testid={`avatar-computer-item-${computer.id}`}
            >
              <div className={styles.itemHead}>
                <strong>{computer.label}</strong>
                <span className={panelStyles.chip}>
                  {t(
                    `avatars.hub.computerKind.${computer.kind}`,
                    COMPUTER_KIND_LABEL[computer.kind] ?? computer.kind,
                  )}
                </span>
                <span className={panelStyles.chip} data-state={computer.status}>
                  {t(
                    `avatars.hub.computerStatus.${computer.status}`,
                    COMPUTER_STATUS_LABEL[computer.status] ?? computer.status,
                  )}
                </span>
              </div>
              <p className={styles.itemMeta}>
                {computer.rootPath
                  ? t("avatars.hub.computerRootPath", "Root path: {{path}}", {
                      path: computer.rootPath,
                    })
                  : t("avatars.hub.computerNoRootPath", "No root path recorded")}
              </p>
              {computer.capabilities.length > 0 ? (
                <p className={styles.itemMeta}>
                  {t("avatars.hub.computerCapabilities", "Capabilities: {{list}}", {
                    list: computer.capabilities.join(", "),
                  })}
                </p>
              ) : null}
              <p className={styles.itemMeta}>
                {computer.lastSeenAt
                  ? t("avatars.hub.computerLastSeen", "Last seen: {{time}}", {
                      time: formatWhen(computer.lastSeenAt),
                    })
                  : t("avatars.hub.computerNeverSeen", "Never seen")}
              </p>
              {computer.takeoverBy ? (
                <p className={styles.itemMeta}>
                  {t("avatars.hub.computerTakeoverBy", "Taken over by {{userId}}", {
                    userId: computer.takeoverBy,
                  })}
                </p>
              ) : null}
              <div className={styles.itemActions}>
                <button
                  className={page.secondaryButton}
                  type="button"
                  onClick={() => void onHeartbeat(computer)}
                  disabled={busy !== null}
                >
                  {busy === `heartbeat:${computer.id}`
                    ? t("avatars.hub.heartbeatSending", "Sending heartbeat…")
                    : t("avatars.hub.heartbeatReady", "Heartbeat ready")}
                </button>
                {computer.status === "takeover" ? (
                  <button
                    className={page.secondaryButton}
                    type="button"
                    onClick={() => void onRelease(computer)}
                    disabled={busy !== null}
                  >
                    {busy === `release:${computer.id}`
                      ? t("avatars.hub.releasing", "Releasing…")
                      : t("avatars.hub.release", "Release")}
                  </button>
                ) : (
                  <button
                    className={page.secondaryButton}
                    type="button"
                    onClick={() => void onTakeover(computer)}
                    disabled={busy !== null}
                  >
                    {busy === `takeover:${computer.id}`
                      ? t("avatars.hub.takingOver", "Taking over…")
                      : t("avatars.hub.takeover", "Takeover")}
                  </button>
                )}
                <button
                  className={styles.dangerButton}
                  type="button"
                  onClick={() => void onDeleteComputer(computer)}
                  disabled={busy !== null}
                  aria-label={t("avatars.hub.deleteComputerLabel", "Delete computer {{label}}", {
                    label: computer.label,
                  })}
                >
                  <Trash2 size={14} aria-hidden="true" />
                  {busy === `delete:${computer.id}`
                    ? t("avatars.hub.deleting", "Deleting…")
                    : t("avatars.hub.delete", "Delete")}
                </button>
              </div>
            </li>
          ))}
        </ul>
      ) : null}

      {formError ? (
        <p
          className={page.errorBanner}
          role="alert"
          data-testid="avatar-computer-form-error"
        >
          {formError}
        </p>
      ) : null}
      {itemError ? (
        <p
          className={page.errorBanner}
          role="alert"
          data-testid="avatar-computer-item-error"
        >
          {itemError}
        </p>
      ) : null}
      {notice ? (
        <p
          className={page.successBanner}
          role="status"
          data-testid="avatar-computer-notice"
        >
          {notice}
        </p>
      ) : null}

      <form
        className={styles.panelForm}
        onSubmit={(event) => void onRegister(event)}
        data-testid="avatar-computer-form"
      >
        <div className={page.formGrid}>
          <label htmlFor="avatar-computer-label">
            {t("avatars.hub.computerLabel", "Computer label")}
            <input
              id="avatar-computer-label"
              value={label}
              onChange={(event) => setLabel(event.target.value)}
              spellCheck={false}
            />
          </label>
          <label htmlFor="avatar-computer-kind">
            {t("avatars.hub.computerKindLabel", "Computer kind")}
            <select
              id="avatar-computer-kind"
              value={kind}
              onChange={(event) =>
                setKind(event.target.value as AvatarComputerKind)
              }
            >
              {AVATAR_COMPUTER_KINDS.map((entry) => (
                <option key={entry} value={entry}>
                  {COMPUTER_KIND_LABEL[entry]}
                </option>
              ))}
            </select>
          </label>
          <label className={page.wideField} htmlFor="avatar-computer-root">
            {t("avatars.hub.computerRootPathLabel", "Root path")}
            <input
              id="avatar-computer-root"
              aria-label={t("avatars.hub.computerRootPathLabel", "Root path")}
              value={rootPath}
              onChange={(event) => setRootPath(event.target.value)}
              spellCheck={false}
            />
            <small>
              {t(
                "avatars.hub.computerRootPathHint",
                "Optional workspace-relative or absolute path for this computer.",
              )}
            </small>
          </label>
        </div>
        <div className={page.formActions}>
          <button
            className={page.primaryButton}
            type="submit"
            disabled={registering || label.trim().length === 0}
          >
            {registering
              ? t("avatars.hub.computerRegistering", "Registering…")
              : t("avatars.hub.computerRegister", "Register computer")}
          </button>
        </div>
      </form>
    </section>
  );
}

function AvatarRoutinesSection({
  client,
  workspaceId,
  avatarId,
  refreshToken,
}: {
  client: ControlPlaneClient;
  workspaceId: string;
  avatarId: string;
  refreshToken: number;
}) {
  const { t } = useTranslation();
  const [automations, setAutomations] = useState<AutomationDto[] | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [reload, setReload] = useState(0);

  useEffect(() => {
    let cancelled = false;
    const controller = new AbortController();
    setLoading(true);
    setError(null);
    void client
      .listAutomations(workspaceId, controller.signal)
      .then((result) => {
        if (cancelled) return;
        setAutomations(result.automations);
        setError(null);
      })
      .catch((failure: unknown) => {
        if (cancelled) return;
        setAutomations(null);
        setError(errorMessage(failure));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [client, workspaceId, reload, refreshToken]);

  const routines = (automations ?? []).filter(
    (automation) => automation.avatarId === avatarId,
  );

  return (
    <section
      className={styles.hubSection}
      aria-labelledby="avatar-routines-title"
      data-testid="avatar-routines-section"
    >
      <header className={page.sectionHeader}>
        <div>
          <h3 id="avatar-routines-title">{t("avatars.hub.routines", "Routines")}</h3>
          <p>
            {t(
              "avatars.hub.routinesHint",
              "Workspace automations bound to this Avatar. Other Avatars' automations are not shown here.",
            )}
          </p>
        </div>
      </header>

      {error ? (
        <div
          role="alert"
          data-testid="avatar-routine-error"
          className={styles.sectionError}
        >
          <p className={panelStyles.errorDetail}>{error}</p>
          <button
            className={page.secondaryButton}
            type="button"
            onClick={() => setReload((value) => value + 1)}
          >
            <RefreshCw size={14} aria-hidden="true" />
            {t("avatars.retry", "Try again")}
          </button>
        </div>
      ) : loading && automations === null ? (
        <p role="status" data-testid="avatar-routine-loading">
          {t("avatars.hub.routinesLoading", "Loading routines…")}
        </p>
      ) : automations && routines.length === 0 ? (
        <p
          className={page.note}
          role="status"
          data-testid="avatar-routine-empty"
        >
          {t(
            "avatars.hub.routinesEmpty",
            "No automations are bound to this Avatar.",
          )}
        </p>
      ) : automations ? (
        <ul
          className={styles.plainList}
          aria-label={t("avatars.hub.routinesLabel", "Avatar routines")}
          data-testid="avatar-routine-list"
        >
          {routines.map((routine) => (
            <li key={routine.id} className={styles.itemCard}>
              <div className={styles.itemHead}>
                <strong>{routine.name}</strong>
                <span className={panelStyles.chip} data-state={routine.enabled ? "completed" : "paused"}>
                  {routine.enabled
                    ? t("avatars.hub.routineEnabled", "Enabled")
                    : t("avatars.hub.routineDisabled", "Disabled")}
                </span>
              </div>
              <p className={styles.itemMeta}>
                {t("avatars.hub.routineTrigger", "Trigger: {{trigger}}", {
                  trigger: routine.triggerType,
                })}
                {" · "}
                {routine.lastRunAt
                  ? t("avatars.hub.routineLastRun", "Last run: {{time}}", {
                      time: formatWhen(routine.lastRunAt),
                    })
                  : t("avatars.hub.routineNeverRun", "Never run")}
              </p>
            </li>
          ))}
        </ul>
      ) : null}
    </section>
  );
}

function AvatarUsageSection({
  client,
  workspaceId,
  avatar,
}: {
  client: ControlPlaneClient;
  workspaceId: string;
  avatar: AvatarDto;
}) {
  const { t } = useTranslation();
  const [usageAvatar, setUsageAvatar] = useState<AvatarDto>(avatar);
  const [cents, setCents] = useState("");
  const [note, setNote] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<{ budget: boolean; message: string } | null>(
    null,
  );
  const [notice, setNotice] = useState<string | null>(null);

  useEffect(() => {
    setUsageAvatar(avatar);
  }, [avatar]);

  const parsedCents = Number(cents);
  const centsValid =
    cents.trim().length > 0 &&
    Number.isInteger(parsedCents) &&
    parsedCents >= 1;

  const onRecordUsage = async (event: FormEvent): Promise<void> => {
    event.preventDefault();
    if (!centsValid || saving) return;
    setSaving(true);
    setError(null);
    setNotice(null);
    try {
      const result = await client.recordAvatarUsage(workspaceId, avatar.id, {
        cents: parsedCents,
        ...(note.trim().length > 0 ? { note: note.trim() } : {}),
      });
      setUsageAvatar(result.avatar);
      setNotice(
        t(
          "avatars.hub.usageRecorded",
          "Recorded {{amount}}. Spent is now {{spent}}.",
          {
            amount: formatCents(parsedCents),
            spent: formatCents(result.avatar.spentCents),
          },
        ),
      );
      setCents("");
      setNote("");
    } catch (failure) {
      const message = errorMessage(failure);
      const details =
        typeof failure === "object" && failure !== null
          ? (failure as { kind?: unknown; status?: unknown })
          : {};
      const budget =
        details.kind === "conflict" ||
        details.status === 409 ||
        /budget/i.test(message);
      setError({ budget, message });
    } finally {
      setSaving(false);
    }
  };

  return (
    <section
      className={`${styles.hubSection} ${styles.hubSectionWide}`}
      aria-labelledby="avatar-usage-title"
      data-testid="avatar-usage-section"
    >
      <header className={page.sectionHeader}>
        <div>
          <h3 id="avatar-usage-title">{t("avatars.hub.usage", "Usage")}</h3>
          <p>
            {t(
              "avatars.hub.usageHint",
              "Budget and spend for this Avatar. Recording usage adds to spent; a charge that exceeds the budget is refused by the control plane.",
            )}
          </p>
        </div>
      </header>

      <dl className={page.metadata}>
        <div>
          <dt>{t("avatars.workspaceDetail.budget", "Budget")}</dt>
          <dd data-field="budget">
            {usageAvatar.budgetCents > 0
              ? formatCents(usageAvatar.budgetCents)
              : t("avatars.workspaceDetail.noCap", "No cap set")}
          </dd>
        </div>
        <div>
          <dt>{t("avatars.workspaceDetail.spent", "Spent")}</dt>
          <dd data-field="spent">{formatCents(usageAvatar.spentCents)}</dd>
        </div>
      </dl>

      {usageAvatar.budgetCents > 0 ? (
        <div
          className={styles.usageMeter}
          role="progressbar"
          aria-label={t("avatars.hub.usageMeter", "Usage budget")}
          aria-valuemin={0}
          aria-valuemax={usageAvatar.budgetCents}
          aria-valuenow={Math.min(usageAvatar.spentCents, usageAvatar.budgetCents)}
        >
          <span
            style={{
              width: `${Math.min(
                100,
                Math.round((usageAvatar.spentCents / usageAvatar.budgetCents) * 100),
              )}%`,
            }}
          />
        </div>
      ) : null}

      <form
        className={styles.panelForm}
        onSubmit={(event) => void onRecordUsage(event)}
        data-testid="avatar-usage-form"
      >
        <div className={page.formGrid}>
          <label htmlFor="avatar-usage-cents">
            {t("avatars.hub.usageCents", "Amount (cents)")}
            <input
              id="avatar-usage-cents"
              type="number"
              min={1}
              step={1}
              inputMode="numeric"
              value={cents}
              onChange={(event) => setCents(event.target.value)}
            />
          </label>
          <label htmlFor="avatar-usage-note">
            {t("avatars.hub.usageNote", "Note")}
            <input
              id="avatar-usage-note"
              value={note}
              onChange={(event) => setNote(event.target.value)}
            />
          </label>
        </div>
        {error ? (
          <p
            className={page.errorBanner}
            role="alert"
            data-testid="avatar-usage-error"
          >
            {error.budget
              ? t(
                  "avatars.hub.usageBudgetExceeded",
                  "Budget limit reached — the charge was refused. ",
                )
              : null}
            {error.message}
          </p>
        ) : null}
        {notice ? (
          <p
            className={page.successBanner}
            role="status"
            data-testid="avatar-usage-notice"
          >
            {notice}
          </p>
        ) : null}
        <div className={page.formActions}>
          <button
            className={page.primaryButton}
            type="submit"
            disabled={!centsValid || saving}
          >
            {saving
              ? t("avatars.hub.usageRecording", "Recording…")
              : t("avatars.hub.usageRecord", "Record usage")}
          </button>
        </div>
      </form>
    </section>
  );
}
