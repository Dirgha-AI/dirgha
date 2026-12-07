/**
 * Hooks — read-only view of the lifecycle shell commands the agent loop
 * runs, over the `hooks/list` RPC.
 *
 * Two backends answer that method name. The Python sidecar
 * (`app_server/hooks.py`) returns the user-config shape declared as
 * `HooksListResult` in the generated types; the DeepCode service
 * returns its project-scoped `HookCatalogResult`. Both are normalised
 * into the same view below so the section never has to guess. The
 * sidecar resolves every path itself — no RPC parameter names one
 * (the optional projectId is only the DeepCode contract's required
 * selector and is ignored by the sidecar's user-config v1).
 *
 * Nothing executes from here: test/manual execution stays on the CLI
 * (`dirgha hooks test`), stated in the copy so the read-only boundary
 * is visible rather than implied.
 */

import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";

import type { HookOrigin } from "../../../generated/app-server";
import type { SettingsSectionProps } from "../settingsSections";
import styles from "../../management/ManagementWorkspace.module.css";
import hookStyles from "./HooksSection.module.css";

const HOOK_EVENTS = [
  "before_turn",
  "after_turn",
  "before_tool_call",
  "after_tool_call",
] as const;

interface HookViewEntry {
  command: string;
  matcher?: string;
  origin: HookOrigin;
}

interface HookView {
  events: string[];
  byEvent: Record<string, HookViewEntry[]>;
  projectHooksDisabledDueToTrust: boolean;
  userConfigPath: string | null;
  projectConfigPath: string | null;
}

type ListState =
  | { phase: "loading" }
  | { phase: "error"; message: string }
  | { phase: "ready"; view: HookView };

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function cleanEntry(
  value: Record<string, unknown>,
  originValue: unknown,
): HookViewEntry | null {
  if (typeof value.command !== "string") return null;
  const entry: HookViewEntry = {
    command: value.command,
    origin: originValue === "project" ? "project" : "user",
  };
  if (typeof value.matcher === "string" && value.matcher) {
    entry.matcher = value.matcher;
  }
  return entry;
}

/** Catalogue order first, then any extra event names sorted. */
function orderedEvents(names: Iterable<string>): string[] {
  const present = new Set(names);
  const catalogue = HOOK_EVENTS.filter((event) => present.has(event));
  const extras = [...present]
    .filter((event) => !(HOOK_EVENTS as readonly string[]).includes(event))
    .sort();
  return [...catalogue, ...extras];
}

/**
 * Normalise either `hooks/list` result shape. Throws on anything else
 * so the section shows its error state instead of a fake empty list.
 */
function normalizeHooksResult(raw: unknown): HookView {
  const result = asRecord(raw);
  if (!result) throw new Error("Unexpected hooks response shape.");

  // DeepCode service shape: HookCatalogResult with a flat HookInfo[].
  if (Array.isArray(result.hooks)) {
    const byEvent: Record<string, HookViewEntry[]> = {};
    for (const item of result.hooks) {
      const hook = asRecord(item);
      if (!hook || typeof hook.eventName !== "string") continue;
      const matcher =
        typeof hook.matcher === "string" && hook.matcher ? hook.matcher : undefined;
      const entry = cleanEntry(
        { ...hook, matcher },
        hook.source,
      );
      if (entry) (byEvent[hook.eventName] ??= []).push(entry);
    }
    return {
      events: orderedEvents(Object.keys(byEvent)),
      byEvent,
      projectHooksDisabledDueToTrust: false,
      userConfigPath: null,
      projectConfigPath: null,
    };
  }

  // Sidecar shape: HooksListResult with an event-keyed record.
  const hooksRecord = asRecord(result.hooks);
  if (!hooksRecord) throw new Error("Unexpected hooks response shape.");
  const byEvent: Record<string, HookViewEntry[]> = {};
  for (const [event, value] of Object.entries(hooksRecord)) {
    byEvent[event] = [];
    if (!Array.isArray(value)) continue;
    for (const item of value) {
      const record = asRecord(item);
      const entry = record ? cleanEntry(record, record.origin) : null;
      if (entry) byEvent[event].push(entry);
    }
  }
  const declared = Array.isArray(result.events)
    ? result.events.filter((e): e is string => typeof e === "string")
    : [];
  return {
    events: orderedEvents([...declared, ...Object.keys(byEvent)]),
    byEvent,
    projectHooksDisabledDueToTrust:
      result.projectHooksDisabledDueToTrust === true,
    userConfigPath:
      typeof result.userConfigPath === "string" ? result.userConfigPath : null,
    projectConfigPath:
      typeof result.projectConfigPath === "string"
        ? result.projectConfigPath
        : null,
  };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function HooksSection({ runtime, project }: SettingsSectionProps) {
  const { t } = useTranslation();
  const [state, setState] = useState<ListState>({ phase: "loading" });
  const generation = useRef(0);

  const load = useCallback(async () => {
    const mine = ++generation.current;
    setState({ phase: "loading" });
    try {
      // The sidecar ignores params (user-config v1, no caller-named
      // path); the DeepCode backend requires projectId. Send it when
      // a project is open, an empty selector cast otherwise.
      const params = (
        project ? { projectId: project.id } : {}
      ) as Parameters<typeof runtime.request<"hooks/list">>[1];
      const result: unknown = await runtime.request("hooks/list", params);
      if (mine !== generation.current) return;
      setState({ phase: "ready", view: normalizeHooksResult(result) });
    } catch (error) {
      if (mine !== generation.current) return;
      setState({ phase: "error", message: errorMessage(error) });
    }
  }, [project, runtime]);

  useEffect(() => {
    void load();
  }, [load]);

  const view = state.phase === "ready" ? state.view : null;
  const visibleEvents = view
    ? view.events.filter((event) => (view.byEvent[event]?.length ?? 0) > 0)
    : [];
  const userConfigPath = view?.userConfigPath ?? "~/.dirgha/config.json";

  return (
    <section className={styles.section}>
      <header className={styles.sectionHeader}>
        <div>
          <h2>{t("settings.hooks.title", "Hooks")}</h2>
        </div>
        <div className={styles.headerActions}>
          <button
            className={styles.secondaryButton}
            type="button"
            onClick={() => void load()}
          >
            {t("settings.hooks.refresh", "Refresh")}
          </button>
        </div>
      </header>
      <p className={styles.note}>
        {t(
          "settings.hooks.description",
          "Shell commands the agent loop runs at lifecycle events, defined in the \"hooks\" object of your user config (and of a trusted project's .dirgha/config.json). This view is read-only — nothing runs from here. Use `dirgha hooks list` to inspect and `dirgha hooks test <event> --execute` to run hooks from the CLI.",
        )}
      </p>

      {state.phase === "loading" ? (
        <p className={styles.note} role="status">
          {t("settings.hooks.loading", "Loading hooks…")}
        </p>
      ) : null}

      {state.phase === "error" ? (
        <div role="alert">
          <p className={styles.errorBanner}>
            {t(
              "settings.hooks.error",
              "Couldn't read hooks from the app server.",
            )}{" "}
            {state.message}
          </p>
          <button
            className={styles.secondaryButton}
            type="button"
            onClick={() => void load()}
          >
            {t("settings.hooks.retry", "Try again")}
          </button>
        </div>
      ) : null}

      {state.phase === "ready" && view ? (
        <>
          {view.projectHooksDisabledDueToTrust ? (
            <p className={styles.warningBlock}>
              {t(
                "settings.hooks.trustDisabledBefore",
                "Project hooks are disabled because this project is not trusted:",
              )}{" "}
              <code>{view.projectConfigPath ?? ".dirgha/config.json"}</code>{" "}
              {t(
                "settings.hooks.trustDisabledAfter",
                "Trust the project (for example by running dirgha interactively in it) to enable them.",
              )}
            </p>
          ) : null}

          {visibleEvents.length === 0 ? (
            <p className={styles.note}>
              {t(
                "settings.hooks.emptyBefore",
                "No hooks configured. Define hooks in the \"hooks\" object of",
              )}{" "}
              <code>{userConfigPath}</code>{" "}
              {t(
                "settings.hooks.emptyAfter",
                "(recognised events: before_turn · after_turn · before_tool_call · after_tool_call). The CLI equivalent is",
              )}{" "}
              <code>dirgha hooks list</code>.
            </p>
          ) : (
            visibleEvents.map((event) => (
              <div key={event} className={hookStyles.eventBlock}>
                <h3>
                  <code>{event}</code>
                </h3>
                <div className={hookStyles.entryList}>
                  {(view.byEvent[event] ?? []).map((entry, index) => (
                    <article key={index} className={hookStyles.entry}>
                      <code className={hookStyles.command}>{entry.command}</code>
                      {entry.matcher ? (
                        <span className={hookStyles.meta}>
                          {t("settings.hooks.matcher", "matcher")}:{" "}
                          <code>{entry.matcher}</code>
                        </span>
                      ) : null}
                      <span className={`${styles.badge} ${hookStyles.originBadge}`}>
                        {entry.origin === "project"
                          ? t("settings.hooks.origin.project", "Project")
                          : t("settings.hooks.origin.user", "User")}
                      </span>
                    </article>
                  ))}
                </div>
              </div>
            ))
          )}

          <p className={styles.note}>
            {t("settings.hooks.userConfig", "User config")}:{" "}
            <code>{userConfigPath}</code>
            {view.projectConfigPath ? (
              <>
                {" · "}
                {t("settings.hooks.projectConfig", "Project config")}:{" "}
                <code>{view.projectConfigPath}</code>
              </>
            ) : null}
          </p>
        </>
      ) : null}
    </section>
  );
}
