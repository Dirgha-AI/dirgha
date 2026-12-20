/**
 * The selector's words.
 *
 * English strings live here as i18next defaults, the same convention the rest
 * of the desktop uses: an untranslated key renders its English text. A notice
 * exists for every phase that cannot fill all three levels, and none exists
 * for a healthy connection — no banner when there is nothing to say.
 */

import type { ScopePhase } from "./scopeContract";

export type Translate = (key: string, fallback: string) => string;

export function levelLabelFor(
  level: "organization" | "project" | "workspace",
  t: Translate,
): string {
  if (level === "organization") return t("scope.organization", "Organization");
  if (level === "project") return t("scope.project", "Project");
  return t("scope.workspace", "Workspace");
}

export function phaseLabelFor(phase: ScopePhase, t: Translate): string {
  if (phase === "ready") return t("scope.phase.ready", "Connected");
  if (phase === "connecting") return t("scope.phase.connecting", "Connecting");
  if (phase === "unconfigured") return t("scope.phase.unconfigured", "Local only");
  if (phase === "offline") return t("scope.phase.offline", "Offline");
  if (phase === "unauthorized") return t("scope.phase.unauthorized", "Not authorised");
  return t("scope.phase.error", "Unavailable");
}

export function emptyFor(
  level: "organization" | "project" | "workspace",
  phase: ScopePhase,
  t: Translate,
): string {
  if (level === "project") return t("scope.empty.project", "No project is open.");
  if (level === "organization") return t("scope.empty.organization", "No organization.");
  if (phase === "unconfigured") {
    return t("scope.empty.workspace.unconfigured", "Connect a control plane to choose one.");
  }
  if (phase === "ready") {
    return t("scope.empty.workspace.none", "This account can't see a workspace.");
  }
  return t("scope.empty.workspace.unavailable", "Workspaces are unavailable while offline.");
}

export interface ScopeNotice {
  title: string;
  body: string;
  canRetry: boolean;
}

export function noticeFor(
  phase: ScopePhase,
  error: string | null,
  workspaceCount: number,
  t: Translate,
): ScopeNotice | null {
  if (phase === "unconfigured") {
    return {
      title: t("scope.notice.unconfigured.title", "No control plane connection"),
      body: t(
        "scope.notice.unconfigured.body",
        "Organization and workspace come from the control plane. Projects still switch locally; connect one in Settings → Control plane to fill the other levels.",
      ),
      canRetry: false,
    };
  }
  if (phase === "offline") {
    return {
      title: t("scope.notice.offline.title", "Control plane unreachable"),
      body:
        error ??
        t(
          "scope.notice.offline.body",
          "The control plane did not answer. Nothing is shown for organizations or workspaces because none could be read; projects still switch locally.",
        ),
      canRetry: true,
    };
  }
  if (phase === "unauthorized") {
    return {
      title: t("scope.notice.unauthorized.title", "Connection refused"),
      body: t(
        "scope.notice.unauthorized.body",
        "The control plane rejected this connection. Check the token in Settings → Control plane.",
      ),
      canRetry: false,
    };
  }
  if (phase === "error") {
    return {
      title: t("scope.notice.error.title", "Could not read scope"),
      body:
        error ??
        t(
          "scope.notice.error.body",
          "The control plane answered with something this build could not read.",
        ),
      canRetry: true,
    };
  }
  if (phase === "ready" && workspaceCount === 0) {
    return {
      title: t("scope.notice.empty.title", "No workspaces yet"),
      body: t(
        "scope.notice.empty.body",
        "This account can't see a workspace. Create one in the control plane, then retry.",
      ),
      canRetry: true,
    };
  }
  return null;
}
