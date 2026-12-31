import { FolderGit2, FolderX, ShieldAlert, ShieldCheck } from "lucide-react";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";

import { isRecoveredHistoryProject } from "../../app/projectPresentation";
import type { Project, Thread } from "../../generated/app-server";
import type { SidecarStatus } from "../../rpc/contracts";
import styles from "./StatusBar.module.css";

interface StatusBarProps {
  runtime: SidecarStatus;
  hostKind: "desktop" | "browser" | undefined;
  project: Project | null;
  thread: Thread | null;
  activeTurns: number;
  queuedTurns: number;
  /** Shell controls that live at the far end of the bar (notifications). */
  trailing?: ReactNode;
}

function baseName(path: string): string {
  const parts = path.split(/[\\/]/).filter(Boolean);
  return parts.at(-1) ?? path;
}

/** The bar speaks tersely where the sidebar footer speaks in sentences. */
function phaseLabel(
  phase: SidecarStatus["phase"],
  t: (key: string, defaultValue: string) => string,
): string {
  switch (phase) {
    case "ready":
      return t("shell.status.phase.ready", "Ready");
    case "starting":
      return t("shell.status.phase.starting", "Starting");
    case "stopping":
      return t("shell.status.phase.stopping", "Stopping");
    case "stopped":
      return t("shell.status.phase.stopped", "Stopped");
    case "crashed":
      return t("shell.status.phase.crashed", "Stopped unexpectedly");
  }
}

/** One short sentence per meaningful phase change; polling ticks stay silent. */
function phaseAnnouncement(
  phase: SidecarStatus["phase"],
  t: (key: string, defaultValue: string) => string,
): string {
  switch (phase) {
    case "ready":
      return t("shell.status.announce.ready", "Runtime ready.");
    case "starting":
      return t("shell.status.announce.starting", "Runtime starting…");
    case "stopping":
      return t("shell.status.announce.stopping", "Runtime stopping…");
    case "stopped":
      return t("shell.status.announce.stopped", "Runtime stopped.");
    case "crashed":
      return t(
        "shell.status.announce.crashed",
        "Runtime stopped unexpectedly.",
      );
  }
}

/**
 * The host/checkout status bar (T-235): one always-visible line naming where
 * Dirgha is running (host kind + service phase), which checkout the current
 * Session belongs to, and any live Turns. It spans the shell's bottom row —
 * App reserves that row, so the composer never paints over it.
 */
export function StatusBar({
  runtime,
  hostKind,
  project,
  thread,
  activeTurns,
  queuedTurns,
  trailing,
}: StatusBarProps) {
  const { t } = useTranslation();
  const [announcement, setAnnouncement] = useState("");
  const previousPhase = useRef(runtime.phase);
  useEffect(() => {
    if (previousPhase.current === runtime.phase) return;
    previousPhase.current = runtime.phase;
    setAnnouncement(phaseAnnouncement(runtime.phase, t));
  }, [runtime.phase, t]);
  const hostLabel =
    hostKind === "browser"
      ? t("shell.status.hostBrowser", "Browser host")
      : hostKind === "desktop"
        ? t("shell.status.hostDesktop", "Desktop host")
        : t("shell.status.hostLocal", "Local host");
  const server = runtime.serverInfo?.serverInfo;
  const worktree = thread?.worktreePath ?? null;
  // A recovered-history checkout has no folder to trust; ThreadHeader says
  // the same, and the bar must not contradict it with a trust claim.
  const recovered = isRecoveredHistoryProject(project);
  const busy =
    runtime.phase === "starting" ||
    runtime.phase === "stopping" ||
    activeTurns > 0;

  return (
    <footer
      className={styles.bar}
      aria-label={t("shell.status.label", "Host and checkout")}
      aria-busy={busy}
    >
      <span className={styles.host} title={server ? `${server.name} ${server.version}` : undefined}>
        <span
          className={styles.dot}
          data-phase={runtime.phase}
          aria-hidden="true"
        />
        <strong>{hostLabel}</strong>
        <span>{phaseLabel(runtime.phase, t)}</span>
      </span>
      <span className={styles.separator} aria-hidden="true">
        ·
      </span>
      {project ? (
        <span
          className={styles.checkout}
          title={worktree ?? project.canonicalPath}
        >
          <FolderGit2 size={13} aria-hidden="true" />
          <span className={styles.checkoutName}>
            {project.displayName} · {baseName(project.canonicalPath)}
          </span>
          {worktree ? (
            <span className={styles.worktree}>
              {t("shell.status.worktree", "Worktree {{name}}", {
                name: baseName(worktree),
              })}
            </span>
          ) : null}
        </span>
      ) : (
        <span className={styles.checkout}>
          {t("shell.status.noCheckout", "No checkout open")}
        </span>
      )}
      {project && recovered ? (
        <span className={styles.unavailable}>
          <FolderX size={13} aria-hidden="true" />
          {t("thread.folderUnavailable", "Folder unavailable")}
        </span>
      ) : project ? (
        project.trustState === "trusted" ? (
          <span className={styles.trusted}>
            <ShieldCheck size={13} aria-hidden="true" />
            {t("shell.status.trusted", "Trusted")}
          </span>
        ) : (
          <span className={styles.untrusted}>
            <ShieldAlert size={13} aria-hidden="true" />
            {t("shell.status.untrusted", "Not trusted")}
          </span>
        )
      ) : null}
      {activeTurns > 0 ? (
        <span className={styles.activity}>
          {t("shell.status.activeTurns", "{{count}} active", {
            count: activeTurns,
          })}
        </span>
      ) : null}
      {queuedTurns > 0 ? (
        <span className={styles.activity}>
          {t("shell.status.queuedTurns", "{{count}} queued", {
            count: queuedTurns,
          })}
        </span>
      ) : null}
      {trailing ? <span className={styles.trailing}>{trailing}</span> : null}
      <p
        className={styles.srOnly}
        role="status"
        aria-live="polite"
        aria-atomic="true"
      >
        {announcement}
      </p>
    </footer>
  );
}
