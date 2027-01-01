import {
  Check,
  ChevronDown,
  Cpu,
  RefreshCw,
  Search,
} from "lucide-react";
import type { TFunction } from "i18next";
import { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";

import type {
  ConnectionInfo,
  CatalogModel,
  ModelCatalogResult,
  Project,
  SettingsSnapshot,
  Thread,
} from "../../generated/app-server";
import { connectionErrorText, connectionLabel } from "../../app/errorText";
import { Dialog } from "../../components/Dialog";
import type { ClientRuntime } from "../../rpc/contracts";
import { FirstRunModelSetup } from "../onboarding/FirstRunModelSetup";
import { hasUsableProvider } from "../onboarding/providerReadiness";
import { useConnectionCatalog } from "../settings/useConnectionCatalog";
import { effortLabel } from "./effortLabel";
import styles from "./ModelPicker.module.css";

interface ModelPickerProps {
  runtime: ClientRuntime;
  project: Project | null;
  thread: Thread | null;
  settings: SettingsSnapshot | null;
  disabled: boolean;
  /** Opens Settings → Agent config so a missing credential can be added. */
  onConfigureModel?: () => void;
  onChange(
    connectionId: string | null,
    model: string | null,
    reasoningEffort: string | null,
    contextWindow: number | null,
  ): void;
}

export function ModelPicker({
  runtime,
  project,
  thread,
  settings,
  disabled,
  onConfigureModel,
  onChange,
}: ModelPickerProps) {
  const { t } = useTranslation();
  const rootRef = useRef<HTMLDivElement | null>(null);
  const connectionController = useConnectionCatalog(
    runtime,
    project?.id ?? null,
  );
  const {
    catalog: connectionCatalog,
    models: listModels,
  } = connectionController;
  const [open, setOpen] = useState(false);
  const [connectionId, setConnectionId] = useState("");
  const [modelId, setModelId] = useState("");
  const [reasoningEffort, setReasoningEffort] = useState("auto");
  const [contextWindow, setContextWindow] = useState<number | null>(null);
  const [catalog, setCatalog] = useState<ModelCatalogResult | null>(null);
  const [refreshingModels, setRefreshingModels] = useState(false);
  const [modelFailure, setModelFailure] = useState<{
    connectionId: string;
    message: string;
  } | null>(null);
  const [query, setQuery] = useState("");
  const [manualModel, setManualModel] = useState("");
  const defaults = agentDefaults(settings);
  const effectiveModel = thread?.model ?? defaults.model;
  const effectiveConnection = resolveConnection(
    connectionCatalog?.connections ?? [],
    thread?.connectionId ?? defaults.connection,
    effectiveModel,
  );
  const selectedConnectionId = connectionId || effectiveConnection?.id || "";
  const connections = connectionCatalog?.connections ?? [];
  const selectedConnection =
    connections.find((connection) => connection.id === selectedConnectionId) ??
    null;
  // A connection with no credential (or one that is disabled) cannot run a
  // model: its rows are disabled and the dialog says what to do instead of
  // offering a choice that fails on the first Turn. A local template
  // (Ollama, no key required) stays selectable: choosing it for the Session
  // is how a running local endpoint becomes usable.
  const selectedConnectionBlocked = selectedConnection
    ? !selectedConnection.enabled ||
      selectedConnection.credentialSource === "missing"
    : false;
  // The chip follows the Session's own connection (or the agent default),
  // not the picker's fallback to a local template: a fresh install with no
  // Session choice still reads "No model connected" until one is applied.
  const sessionConnectionId = thread?.connectionId ?? defaults.connection ?? null;
  const noUsableProvider =
    connectionCatalog !== null &&
    !hasUsableProvider(connections, sessionConnectionId);
  const selectedModel = useMemo(
    () =>
      catalog?.connectionId === selectedConnectionId
        ? catalog.models.find((model) => model.id === modelId) ?? null
        : null,
    [catalog, modelId, selectedConnectionId],
  );
  const effortOptions = useMemo(
    () => reasoningOptions(selectedModel),
    [selectedModel],
  );
  const validReasoningEffort = effortOptions.includes(reasoningEffort)
    ? reasoningEffort
    : "auto";
  const effectiveEffort =
    thread?.reasoningEffort ?? defaults.reasoningEffort ?? "auto";
  // The trigger's visible text: the model on the strong and the effort on the
  // em. The accessible name is built from the same two strings, so a screen
  // reader hears exactly what a sighted user reads (WCAG 2.5.3).
  const triggerModel = noUsableProvider
    ? t("composer.model.setup", "Set up a model")
    : effectiveModel ||
      (connectionCatalog === null
        ? t("composer.model.checking", "Checking model…")
        : t("composer.model.notSelected", "No model selected"));
  const triggerEffort = effortLabel(effectiveEffort, t);
  const effectiveContextWindow = thread?.contextWindow ?? null;
  const contextOptions = useMemo(
    () =>
      contextWindowOptions(
        selectedModel?.contextWindow ?? null,
        contextWindow,
      ),
    [contextWindow, selectedModel?.contextWindow],
  );

  useEffect(() => {
    if (!open || !selectedConnectionId) return;
    let cancelled = false;
    void listModels(selectedConnectionId)
      .then((result) => {
        if (!cancelled) {
          setCatalog(result);
          setModelFailure(null);
        }
      })
      .catch((cause) => {
        if (!cancelled) {
          setModelFailure({
            connectionId: selectedConnectionId,
            message: cause instanceof Error ? cause.message : String(cause),
          });
        }
      });
    return () => {
      cancelled = true;
    };
  }, [listModels, open, selectedConnectionId]);

  const models = useMemo(() => {
    const normalized = query.trim().toLocaleLowerCase();
    return (
      catalog?.connectionId === selectedConnectionId ? catalog.models : []
    )
      .filter(
        (model) =>
          !normalized ||
          model.id.toLocaleLowerCase().includes(normalized) ||
          model.name.toLocaleLowerCase().includes(normalized),
      )
      .slice(0, 120);
  }, [catalog, query, selectedConnectionId]);
  const typedModel = manualModel.trim();
  const typedNotInCatalog =
    typedModel !== "" &&
    !(
      catalog?.connectionId === selectedConnectionId &&
      catalog.models.some((model) => model.id === typedModel)
    );
  const errorContext = {
    label: selectedConnection?.label ?? null,
    apiBase: selectedConnection?.apiBase ?? null,
    local: selectedConnection?.local ?? false,
  };
  const modelError =
    modelFailure?.connectionId === selectedConnectionId
      ? connectionErrorText(modelFailure.message, errorContext, t)
      : null;
  const catalogError =
    catalog?.connectionId === selectedConnectionId && catalog.error
      ? connectionErrorText(catalog.error, errorContext, t)
      : null;
  const connectionHint =
    selectedConnection && selectedConnectionBlocked
      ? blockedConnectionHint(selectedConnection, t)
      : null;
  const loadingModels =
    refreshingModels ||
    Boolean(
      open &&
        selectedConnectionId &&
        catalog?.connectionId !== selectedConnectionId &&
        !modelError,
    );
  const refreshUnavailable =
    !selectedConnectionId || selectedConnectionBlocked;

  const effortText = (value: string) => effortLabel(value, t);

  const apply = () => {
    if (!selectedConnectionId || !modelId) return;
    onChange(
      selectedConnectionId,
      modelId,
      validReasoningEffort,
      contextWindow,
    );
    setOpen(false);
    setQuery("");
    setManualModel("");
  };

  const refresh = async () => {
    if (!selectedConnectionId) return;
    setRefreshingModels(true);
    setModelFailure(null);
    try {
      setCatalog(await listModels(selectedConnectionId, true));
    } catch (cause) {
      setModelFailure({
        connectionId: selectedConnectionId,
        message: cause instanceof Error ? cause.message : String(cause),
      });
    } finally {
      setRefreshingModels(false);
    }
  };

  return (
    <div className={styles.picker} ref={rootRef}>
      <button
        type="button"
        className={styles.trigger}
        onClick={() => {
          if (!open && !connectionId && effectiveConnection) {
            setConnectionId(effectiveConnection.id);
          }
          if (!open) {
            setModelId(effectiveModel ?? "");
            setReasoningEffort(effectiveEffort);
            setContextWindow(effectiveContextWindow);
          }
          setOpen((current) => !current);
        }}
        disabled={disabled}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={`${t("composer.model.label", "Model for this chat")}: ${triggerModel}, ${triggerEffort}`}
        title={[
          t("composer.model.title", "Connection and model for this chat"),
          [
            effectiveConnection?.label ??
              t("composer.model.automatic", "Automatic"),
            effortText(effectiveEffort),
            effectiveContextWindow
              ? t("composer.model.contextCap", "{{tokens}} context limit", {
                  tokens: formatTokens(effectiveContextWindow),
                })
              : t("composer.model.autoContext", "Auto context"),
          ].join(" · "),
        ].join("\n")}
      >
        <Cpu size={13} />
        <strong>{triggerModel}</strong>
        {/* A real space, not just the flex gap: the two words have separate
            text nodes, so an accessible name built from them tokenises the
            same way the visible text does. */}
        {" "}
        <em>{triggerEffort}</em>
        <ChevronDown size={12} />
      </button>

      {open && noUsableProvider && connectionCatalog ? (
        <Dialog
          as="section"
          className={styles.menu}
          data-popover=""
          label={t("composer.model.setupTitle", "Set up a model")}
          dismissOnPressOutside={rootRef}
          onClose={() => setOpen(false)}
        >
          <FirstRunModelSetup
            runtime={runtime}
            controller={connectionController}
            initialTemplate={
              selectedConnectionBlocked
                ? (selectedConnection?.providerName ?? "")
                : ""
            }
            onSaved={(savedConnectionId, savedModelId) => {
              onChange(savedConnectionId, savedModelId, "auto", null);
              setOpen(false);
            }}
          />
        </Dialog>
      ) : null}

      {open && !noUsableProvider ? (
        <Dialog
          as="section"
          className={styles.menu}
          data-popover=""
          label={t("composer.model.choose", "Choose connection and model")}
          dismissOnPressOutside={rootRef}
          onClose={() => setOpen(false)}
        >
          <header>
            <div>
              <strong>{t("composer.model.heading", "Model for this chat")}</strong>
              <span>
                {t(
                  "composer.model.historyNote",
                  "History stays in this chat when the model changes.",
                )}
              </span>
            </div>
            <button
              type="button"
              onClick={() => void refresh()}
              disabled={refreshUnavailable || loadingModels}
              aria-label={t("composer.model.refresh", "Refresh model catalog")}
              title={
                refreshUnavailable
                  ? t(
                      "composer.model.refreshUnavailable",
                      "Connect a model provider to refresh",
                    )
                  : t("composer.model.refresh", "Refresh model catalog")
              }
            >
              <RefreshCw size={14} aria-hidden="true" />
            </button>
          </header>

          <label className={styles.connectionField}>
            {t("composer.model.connection", "Connection")}
            <select
              value={selectedConnectionId}
              onChange={(event) => {
                setConnectionId(event.target.value);
                setModelId("");
                setReasoningEffort("auto");
                setContextWindow(null);
                setModelFailure(null);
                setQuery("");
              }}
            >
              <option value="">
                {t("composer.model.chooseConnection", "Choose a connection")}
              </option>
              {connectionCatalog?.connections.map((connection) => (
                <option
                  key={connection.id}
                  value={connection.id}
                  disabled={
                    !connection.enabled ||
                    connection.credentialSource === "missing"
                  }
                >
                  {connection.label}
                  {connection.configured
                    ? ""
                    : t("composer.model.credentialNeeded", " · needs an API key")}
                </option>
              ))}
            </select>
          </label>

          {connectionHint ? (
            <div className={styles.connectNotice} role="note">
              <span>{connectionHint}</span>
              {onConfigureModel ? (
                <button type="button" onClick={onConfigureModel}>
                  {selectedConnection?.credentialSource === "missing"
                    ? t("composer.model.connectAction", "Connect {{label}}", {
                        label:
                          selectedConnection.label ||
                          connectionLabel(selectedConnection.id),
                      })
                    : t("composer.model.setupAction", "Open Settings")}
                </button>
              ) : null}
            </div>
          ) : null}

          {selectedConnectionBlocked ? null : (
            <label className={styles.search}>
              <Search size={14} />
              <span>{t("composer.model.search", "Search models")}</span>
              <input
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                placeholder={t(
                  "composer.model.searchPlaceholder",
                  "Search model IDs",
                )}
                autoFocus
              />
            </label>
          )}

          <div className={styles.models} role="listbox">
            {models.map((model) => {
              const selected = model.id === modelId;
              return (
                <button
                  type="button"
                  role="option"
                  aria-selected={selected}
                  aria-disabled={selectedConnectionBlocked || undefined}
                  disabled={selectedConnectionBlocked}
                  key={model.id}
                  onClick={() => {
                    if (selectedConnectionBlocked) return;
                    setModelId(model.id);
                    setManualModel("");
                    setReasoningEffort("auto");
                    setContextWindow(null);
                  }}
                >
                  <span>
                    <strong>{model.name}</strong>
                    <code>{model.id}</code>
                  </span>
                  <small>
                    {t("composer.model.contextSize", "{{tokens}} context", {
                      tokens: formatTokens(model.contextWindow),
                    })}
                    {model.reasoning
                      ? t("composer.model.thinkingTag", " · Reasoning")
                      : ""}
                    {selected ? <Check size={12} /> : null}
                  </small>
                </button>
              );
            })}
            {loadingModels ? (
              <p>{t("composer.model.loading", "Loading model catalog…")}</p>
            ) : null}
            {!loadingModels && !models.length ? (
              <p>
                {connectionHint ? null : (
                  modelError ??
                  catalogError ??
                  t(
                    "composer.model.noMatches",
                    "No matching models. Enter a model ID below.",
                  )
                )}
              </p>
            ) : null}
          </div>

          <section
            className={styles.effort}
            aria-label={t("composer.model.effort", "Reasoning effort")}
          >
            <div>
              <strong>{t("composer.model.thinking", "Reasoning effort")}</strong>
              <span>
                {selectedModel?.reasoning
                  ? t(
                      "composer.model.effortApplies",
                      "Applies to every reply in this chat.",
                    )
                  : t(
                      "composer.model.noEffort",
                      "This model has no adjustable reasoning effort.",
                    )}
              </span>
            </div>
            <div
              role="radiogroup"
              aria-label={t("composer.model.effortLevel", "Reasoning effort level")}
            >
              {effortOptions.map((effort) => (
                <button
                  type="button"
                  role="radio"
                  aria-checked={validReasoningEffort === effort}
                  key={effort}
                  onClick={() => setReasoningEffort(effort)}
                >
                  {effortText(effort)}
                </button>
              ))}
            </div>
          </section>

          <section
            className={styles.context}
            aria-label={t("composer.model.contextWindow", "Context window")}
          >
            <div>
              <strong>{t("composer.model.context", "Context")}</strong>
              <span>
                {t(
                  "composer.model.contextNote",
                  "Limit how much context a reply can use. A lower limit trims older messages sooner.",
                )}
              </span>
            </div>
            <select
              aria-label={t("composer.model.contextWindowCap", "Context limit")}
              value={contextWindow ?? ""}
              disabled={!selectedModel}
              onChange={(event) =>
                setContextWindow(
                  event.target.value ? Number(event.target.value) : null,
                )
              }
            >
              <option value="">
                {t("composer.model.automatic", "Automatic")}
                {selectedModel
                  ? ` · ${formatTokens(selectedModel.contextWindow)}`
                  : ""}
              </option>
              {contextOptions.map((value) => (
                <option key={value} value={value}>
                  {formatTokens(value)}
                </option>
              ))}
            </select>
          </section>

          <footer>
            <input
              value={manualModel}
              onChange={(event) => {
                setManualModel(event.target.value);
                setModelId(event.target.value.trim());
                setReasoningEffort("auto");
                setContextWindow(null);
              }}
              placeholder={t("composer.model.exactId", "Model ID")}
              aria-label={t("composer.model.exactId", "Model ID")}
              disabled={selectedConnectionBlocked}
            />
            <button
              type="button"
              className={styles.apply}
              onClick={apply}
              disabled={
                !selectedConnectionId || selectedConnectionBlocked || !modelId
              }
            >
              {t("composer.model.apply", "Apply")}
            </button>
            <button
              type="button"
              className={styles.reset}
              onClick={() => {
                onChange(null, null, null, null);
                setOpen(false);
              }}
            >
              {t("composer.model.useDefaults", "Use defaults")}
            </button>
            {typedNotInCatalog ? (
              <p className={styles.exactNote} role="note">
                {t(
                  "composer.model.notInCatalog",
                  "Not in catalog — use anyway",
                )}
              </p>
            ) : null}
          </footer>
        </Dialog>
      ) : null}
    </div>
  );
}

function blockedConnectionHint(
  connection: ConnectionInfo,
  t: TFunction,
): string {
  const label = connection.label || connectionLabel(connection.id);
  if (!connection.enabled) {
    return t(
      "composer.model.disabledConnection",
      "{{label}} is disabled in Settings → Agent config.",
      { label },
    );
  }
  return t(
    "composer.model.connectFirst",
    "{{label}} needs an API key before its models can run.",
    { label },
  );
}

function agentDefaults(
  settings: SettingsSnapshot | null,
): {
  connection: string | null;
  model: string | null;
  reasoningEffort: string | null;
} {
  const defaults = settings?.agents.defaults;
  if (typeof defaults !== "object" || defaults === null || Array.isArray(defaults)) {
    return { connection: null, model: null, reasoningEffort: null };
  }
  const connection =
    typeof defaults.connection === "string" && defaults.connection
      ? defaults.connection
      : typeof defaults.provider === "string" && defaults.provider !== "auto"
        ? defaults.provider
        : null;
  const model =
    typeof defaults.model === "string" && defaults.model ? defaults.model : null;
  const reasoningEffort =
    typeof defaults.reasoningEffort === "string" && defaults.reasoningEffort
      ? defaults.reasoningEffort
      : typeof defaults.reasoning_effort === "string" && defaults.reasoning_effort
        ? defaults.reasoning_effort
        : null;
  return { connection, model, reasoningEffort };
}

/** The efforts a model offers: always "auto", then "none" when it may skip. */
function reasoningOptions(model: CatalogModel | null): string[] {
  const capabilities = model?.reasoning;
  if (!capabilities) return ["auto"];
  return [
    "auto",
    ...(capabilities.mandatory ? [] : ["none"]),
    ...capabilities.supportedEfforts,
  ];
}

function resolveConnection(
  connections: ConnectionInfo[],
  selectedId: string | null,
  model: string | null,
): ConnectionInfo | null {
  if (selectedId) {
    const selected = connections.find((connection) => connection.id === selectedId);
    if (selected) return selected;
  }
  const prefix = model?.split("/", 1)[0]?.toLocaleLowerCase();
  return (
    connections.find(
      (connection) =>
        connection.id === prefix || connection.providerName === prefix,
    ) ??
    connections.find((connection) => connection.configured && connection.enabled) ??
    null
  );
}

function formatTokens(value: number): string {
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`;
  if (value >= 1_000) return `${Math.round(value / 1_000)}K`;
  return String(value);
}

function contextWindowOptions(
  published: number | null,
  current: number | null,
): number[] {
  if (!published) return [];
  const options = [32_000, 64_000, 128_000, 256_000, 512_000, 1_000_000].filter(
    (value) => value < published,
  );
  if (current && current <= published) options.push(current);
  return [...new Set(options)].sort((left, right) => left - right);
}
