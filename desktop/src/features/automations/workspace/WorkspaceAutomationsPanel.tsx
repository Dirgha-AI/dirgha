import { Clock3, Plus, RefreshCw } from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";

import { useMediaQuery } from "../../../app/useMediaQuery";
import { confirmAction } from "../../../platform/confirmAction";
import type {
  AutomationDto,
  AutomationTriggerType,
} from "../../controlplane/controlPlaneContract";
import page from "../../management/ManagementWorkspace.module.css";
import { AutomationEditorForm } from "./AutomationEditorForm";
import {
  EMPTY_FORM,
  formFromAutomation,
  normalizeForm,
  previewNextRun,
  toCreateRequest,
  toUpdateRequest,
  validateForm,
  type AutomationFormValues,
  type ValidationIssue,
} from "./automationEditor";
import { WorkspaceAutomationCard } from "./WorkspaceAutomationCard";
import type { WorkspaceAutomationsClient } from "./workspaceAutomationsClient";

interface WorkspaceAutomationsPanelProps {
  /** Null while the control plane is unconfigured or not answering. */
  client: WorkspaceAutomationsClient | null;
  workspaceId: string | null;
  workspaceName?: string | null;
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Workspace automations: the control plane's saved prompts with cron or
 * interval schedules. The panel only reads and writes through the injected
 * client; Run now queues a durable run row on the server and never executes
 * anything in the renderer.
 */
export function WorkspaceAutomationsPanel({
  client,
  workspaceId,
  workspaceName = null,
}: WorkspaceAutomationsPanelProps) {
  const { t } = useTranslation();
  const narrow = useMediaQuery("(max-width: 559px)");
  const wide = useMediaQuery("(min-width: 960px)");
  const layout = narrow ? "narrow" : wide ? "wide" : "medium";

  const [automations, setAutomations] = useState<AutomationDto[] | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [editor, setEditor] = useState<AutomationFormValues | null>(null);
  const [originalTriggerType, setOriginalTriggerType] =
    useState<AutomationTriggerType>("cron");
  const [issues, setIssues] = useState<ValidationIssue[]>([]);

  const canCall = client !== null && workspaceId !== null;

  const load = useCallback(async () => {
    if (!client || !workspaceId) return;
    setLoading(true);
    setError(null);
    try {
      setAutomations(await client.list(workspaceId));
    } catch (cause) {
      setError(message(cause));
    } finally {
      setLoading(false);
    }
  }, [client, workspaceId]);

  useEffect(() => {
    setAutomations(null);
    setEditor(null);
    setIssues([]);
    setError(null);
    setNotice(null);
    setBusy(null);
    if (canCall) void load();
  }, [canCall, load]);

  const sorted = useMemo(
    () => (automations ?? []).slice().sort((a, b) => a.name.localeCompare(b.name)),
    [automations],
  );

  const openCreate = () => {
    setEditor({ ...EMPTY_FORM });
    setOriginalTriggerType("cron");
    setIssues([]);
    setNotice(null);
  };

  const openEdit = (automation: AutomationDto) => {
    setEditor(formFromAutomation(automation));
    setOriginalTriggerType(automation.triggerType);
    setIssues([]);
    setNotice(null);
  };

  const save = async () => {
    if (!client || !workspaceId || !editor) return;
    const form = normalizeForm(editor);
    const found = validateForm(form);
    setIssues(found);
    if (found.length > 0) return;
    setBusy("save");
    setError(null);
    try {
      if (form.id) {
        const updated = await client.update(
          workspaceId,
          form.id,
          toUpdateRequest(form, originalTriggerType),
        );
        setAutomations((current) =>
          (current ?? []).map((item) => (item.id === updated.id ? updated : item)),
        );
        setNotice(t("automations.workspace.updated", "Automation updated."));
      } else {
        const created = await client.create(workspaceId, toCreateRequest(form));
        setAutomations((current) => [created, ...(current ?? [])]);
        setNotice(t("automations.workspace.created", "Automation created."));
      }
      setEditor(null);
      setIssues([]);
    } catch (cause) {
      // The server's words are the truth; the list is left untouched.
      setError(message(cause));
    } finally {
      setBusy(null);
    }
  };

  const toggle = async (automation: AutomationDto) => {
    if (!client || !workspaceId || busy) return;
    setBusy(`${automation.id}:toggle`);
    setError(null);
    try {
      const updated = await client.update(workspaceId, automation.id, {
        enabled: !automation.enabled,
      });
      setAutomations((current) =>
        (current ?? []).map((item) => (item.id === updated.id ? updated : item)),
      );
      setNotice(
        updated.enabled
          ? t("automations.workspace.enabledNotice", "Automation enabled.")
          : t("automations.workspace.pausedNotice", "Automation paused."),
      );
    } catch (cause) {
      setError(message(cause));
    } finally {
      setBusy(null);
    }
  };

  const runNow = async (automation: AutomationDto) => {
    if (!client || !workspaceId || busy) return;
    setBusy(`${automation.id}:run`);
    setError(null);
    try {
      const run = await client.runNow(workspaceId, automation.id);
      setNotice(
        t("automations.workspace.runQueued", "Run {{status}} queued for {{name}}.", {
          status: run.status,
          name: automation.name,
        }),
      );
      await load();
    } catch (cause) {
      setError(message(cause));
    } finally {
      setBusy(null);
    }
  };

  const remove = async (automation: AutomationDto) => {
    if (!client || !workspaceId || busy) return;
    const confirmed = await confirmAction(
      t(
        "automations.workspace.removeConfirm",
        "Delete the automation “{{name}}”? Its run history stays with the workspace.",
        { name: automation.name },
      ),
      {
        title: t("automations.workspace.removeTitle", "Delete automation"),
        confirmLabel: t("automations.workspace.remove", "Delete"),
        destructive: true,
      },
    );
    if (!confirmed) return;
    setBusy(`${automation.id}:delete`);
    setError(null);
    try {
      await client.remove(workspaceId, automation.id);
      setAutomations((current) =>
        (current ?? []).filter((item) => item.id !== automation.id),
      );
      setEditor((current) => (current?.id === automation.id ? null : current));
      setNotice(t("automations.workspace.deleted", "Automation deleted."));
    } catch (cause) {
      setError(message(cause));
    } finally {
      setBusy(null);
    }
  };

  const preview = useMemo(
    () => (editor ? previewNextRun(editor, new Date()) : null),
    [editor],
  );

  return (
    <section
      aria-labelledby="workspace-automations-title"
      aria-busy={loading}
      data-layout={layout}
      data-phase={canCall ? "connected" : "offline"}
    >
      <header className={page.sectionHeader}>
        <div>
          <h2 id="workspace-automations-title">
            {t("automations.workspace.title", "Workspace automations")}
          </h2>
          <p>
            {t(
              "automations.workspace.description",
              "Saved prompts with cron or interval schedules. The control plane queues durable runs; this window only reads and writes them.",
            )}
          </p>
        </div>
        {canCall ? (
          <div className={page.headerActions}>
            <button
              className={page.secondaryButton}
              type="button"
              disabled={loading}
              onClick={() => void load()}
            >
              <RefreshCw size={14} />
              {t("automations.workspace.refresh", "Refresh")}
            </button>
            <button className={page.primaryButton} type="button" onClick={openCreate}>
              <Plus size={14} />
              {t("automations.workspace.new", "New automation")}
            </button>
          </div>
        ) : null}
      </header>

      {!canCall ? (
        <div className={page.emptyState} role="status">
          <h3>
            {t("automations.workspace.offlineTitle", "The control plane is not connected")}
          </h3>
          <p>
            {t(
              "automations.workspace.offlineBody",
              "Workspace automations live in the control plane. Connect it above, then reopen this tab. Nothing is read, created or run while the connection is unavailable.",
            )}
          </p>
        </div>
      ) : (
        <>
          {workspaceName ? (
            <div className={page.contextBar}>
              <strong>{workspaceName}</strong>
              <span>
                {t(
                  "automations.workspace.context",
                  "Cron expressions are evaluated in UTC; the server owns nextRunAt.",
                )}
              </span>
            </div>
          ) : null}

          {notice ? (
            <p className={page.successBanner} role="status">
              {notice}
            </p>
          ) : null}
          {error ? (
            <div className={page.errorBanner} role="alert">
              <span>{error}</span>
              <button type="button" onClick={() => void load()}>
                {t("automations.workspace.retry", "Try again")}
              </button>
            </div>
          ) : null}

          {editor ? (
            <AutomationEditorForm
              values={editor}
              issues={issues}
              preview={preview}
              busy={busy === "save"}
              narrow={narrow}
              onChange={setEditor}
              onCancel={() => setEditor(null)}
              onSave={() => void save()}
            />
          ) : null}

          {automations === null && loading ? (
            <p className={page.emptyCopy}>
              {t("automations.workspace.reading", "Reading workspace automations…")}
            </p>
          ) : null}

          {automations !== null && automations.length === 0 ? (
            <div className={page.emptyState}>
              <h3>{t("automations.workspace.emptyTitle", "No automations yet")}</h3>
              <p>
                {t(
                  "automations.workspace.emptyBody",
                  "This workspace has no saved automations. Create one to schedule a prompt, then Run now for a single execution.",
                )}
              </p>
            </div>
          ) : null}

          <div className={page.cardList}>
            {sorted.map((automation) => (
              <WorkspaceAutomationCard
                key={automation.id}
                automation={automation}
                layout={layout}
                busy={busy !== null}
                onToggle={() => void toggle(automation)}
                onRunNow={() => void runNow(automation)}
                onEdit={() => openEdit(automation)}
                onRemove={() => void remove(automation)}
              />
            ))}
          </div>

          {automations && automations.length > 0 ? (
            <p className={page.emptyCopy}>
              <Clock3 size={12} />{" "}
              {t(
                "automations.workspace.count",
                "{{total}} automations · {{enabled}} enabled",
                {
                  total: automations.length,
                  enabled: automations.filter((item) => item.enabled).length,
                },
              )}
            </p>
          ) : null}
        </>
      )}
    </section>
  );
}
