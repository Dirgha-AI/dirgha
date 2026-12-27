/**
 * One-click local model setup.
 *
 * Checks this computer (RAM, cores, GPU), detects Ollama / llama.cpp /
 * LM Studio, recommends the strongest model that fits, downloads it with
 * progress, saves the connection and verifies it — then makes it the default
 * agent model. Every branch of the plan is rendered from `planLocalSetup`, so
 * the card never offers an action the machine cannot take.
 */

import {
  AlertCircle,
  CheckCircle2,
  Cpu,
  Download,
  RefreshCw,
  Server,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";

import type { ConnectionCatalogController } from "../settings/useConnectionCatalog";
import {
  LOCAL_MODEL_CATALOG,
  findCatalogModel,
  installedModelMatches,
  type LocalModelSpec,
} from "./catalog";
import {
  fitLabel,
  fitLevel,
  formatHardwareSummary,
  formatModelSize,
  recommendLocalModel,
} from "./recommend";
import {
  connectionForLocalModel,
  planLocalSetup,
  pullBytesLabel,
  pullStatusLabel,
} from "./setup";
import {
  UNAVAILABLE_MESSAGE,
  resolveLocalModelTransport,
  type LocalModelTransport,
} from "./transport";
import type {
  HardwareInfo,
  LocalRuntimeId,
  LocalRuntimeProbe,
  PullProgress,
} from "./types";
import styles from "./LocalModelSetup.module.css";

export interface LocalModelSetupProps {
  controller: ConnectionCatalogController;
  /** Persist the local model as the default agent model. */
  onSetDefaultModel?(connectionId: string, modelId: string): Promise<boolean>;
  /** Switch to the cloud-key path (opens the connection editor). */
  onUseCloudKey?(): void;
  /** Injectable for tests; defaults to the Tauri transport. */
  transport?: LocalModelTransport;
}

type Phase = "idle" | "pulling" | "connecting" | "ready";

interface Snapshot {
  hardware: HardwareInfo;
  probe: LocalRuntimeProbe;
}

interface ReadyInfo {
  connectionId: string;
  modelId: string;
  label: string;
}

function errorMessage(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

export function LocalModelSetup({
  controller,
  onSetDefaultModel,
  onUseCloudKey,
  transport,
}: LocalModelSetupProps) {
  const { t } = useTranslation();
  const [resolvedTransport, setResolvedTransport] =
    useState<LocalModelTransport | null>(transport ?? null);
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [selectedModelId, setSelectedModelId] = useState<string | null>(null);
  const [phase, setPhase] = useState<Phase>("idle");
  const [progress, setProgress] = useState<PullProgress | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [readyInfo, setReadyInfo] = useState<ReadyInfo | null>(null);
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  useEffect(() => {
    if (transport) {
      setResolvedTransport(transport);
      return;
    }
    let cancelled = false;
    void resolveLocalModelTransport().then((resolved) => {
      if (!cancelled) setResolvedTransport(resolved);
    });
    return () => {
      cancelled = true;
    };
  }, [transport]);

  const refresh = useCallback(async () => {
    if (!resolvedTransport) return;
    setLoading(true);
    setLoadError(null);
    try {
      const [hardware, probe] = await Promise.all([
        resolvedTransport.hardware(),
        resolvedTransport.probe(),
      ]);
      if (!mounted.current) return;
      setSnapshot({ hardware, probe });
    } catch (cause) {
      if (mounted.current) setLoadError(errorMessage(cause));
    } finally {
      if (mounted.current) setLoading(false);
    }
  }, [resolvedTransport]);

  useEffect(() => {
    if (!resolvedTransport) return;
    void refresh();
  }, [resolvedTransport, refresh]);

  const plan = useMemo(
    () =>
      snapshot ? planLocalSetup(snapshot.hardware, snapshot.probe) : null,
    [snapshot],
  );
  const recommendation = useMemo(
    () =>
      snapshot
        ? recommendLocalModel(snapshot.hardware)
        : null,
    [snapshot],
  );

  useEffect(() => {
    if (selectedModelId === null && recommendation?.primary) {
      setSelectedModelId(recommendation.primary.id);
    }
  }, [recommendation, selectedModelId]);

  const ollama = snapshot?.probe.runtimes.find(
    (runtime) => runtime.id === "ollama",
  );
  const selectedSpec: LocalModelSpec | null = useMemo(() => {
    if (selectedModelId) {
      const found = findCatalogModel(selectedModelId);
      if (found) return found;
    }
    return recommendation?.primary ?? null;
  }, [recommendation, selectedModelId]);
  const selectedInstalled =
    selectedSpec && ollama?.reachable
      ? ollama.models.find((model) =>
          installedModelMatches(model.id, selectedSpec),
        )
      : undefined;

  const connect = useCallback(
    async (runtimeId: LocalRuntimeId, modelId: string, baseUrl: string, label: string) => {
      setPhase("connecting");
      setActionError(null);
      try {
        const connection = connectionForLocalModel(
          runtimeId,
          modelId,
          baseUrl,
          controller.catalog?.connections ?? [],
        );
        await controller.upsert(connection);
        await controller.test(connection.id, modelId, { mode: "quick" });
        if (onSetDefaultModel) {
          await onSetDefaultModel(connection.id, modelId);
        }
        if (!mounted.current) return;
        setReadyInfo({ connectionId: connection.id, modelId, label });
        setPhase("ready");
        void refresh();
      } catch (cause) {
        if (!mounted.current) return;
        setPhase("idle");
        setActionError(errorMessage(cause));
      }
    },
    [controller, onSetDefaultModel, refresh],
  );

  const downloadAndConnect = useCallback(
    async (spec: LocalModelSpec, baseUrl: string) => {
      if (!resolvedTransport) return;
      setPhase("pulling");
      setProgress(null);
      setActionError(null);
      try {
        const outcome = await resolvedTransport.pull(spec.id, (next) => {
          if (mounted.current) setProgress(next);
        });
        if (!mounted.current) return;
        if (outcome.cancelled) {
          setPhase("idle");
          return;
        }
        if (!outcome.ok) {
          setPhase("idle");
          setActionError(outcome.error ?? "The download did not finish.");
          return;
        }
        await connect("ollama", spec.id, baseUrl, spec.label);
      } catch (cause) {
        if (!mounted.current) return;
        setPhase("idle");
        setActionError(errorMessage(cause));
      }
    },
    [connect, resolvedTransport],
  );

  const cancelPull = useCallback(async () => {
    if (!resolvedTransport || !selectedSpec) return;
    try {
      await resolvedTransport.cancelPull(selectedSpec.id);
    } catch {
      // The pull loop also stops on its own error; nothing else to do here.
    }
  }, [resolvedTransport, selectedSpec]);

  const openInstallPage = useCallback(async () => {
    if (!resolvedTransport) return;
    try {
      await resolvedTransport.openInstallPage("ollama");
    } catch (cause) {
      setActionError(errorMessage(cause));
    }
  }, [resolvedTransport]);

  const busy = phase === "pulling" || phase === "connecting";
  const alternatives = recommendation?.alternatives ?? [];
  const showPicker =
    alternatives.length > 1 &&
    plan !== null &&
    (plan.kind === "pull" ||
      plan.kind === "start-ollama" ||
      plan.kind === "install-ollama");

  const hardwareLine = snapshot
    ? formatHardwareSummary(snapshot.hardware)
    : null;

  return (
    <section
      className={styles.card}
      aria-labelledby="local-model-setup-title"
    >
      <header className={styles.header}>
        <div>
          <p className={styles.eyebrow}>
            {t("localModels.eyebrow", "Local models")}
          </p>
          <h2 id="local-model-setup-title">
            {t("localModels.title", "Run a model on this computer")}
          </h2>
        </div>
        <button
          className={styles.iconButton}
          type="button"
          onClick={() => void refresh()}
          disabled={loading || busy}
          aria-label={t("localModels.refresh", "Refresh local model status")}
          title={t("localModels.refresh", "Refresh local model status")}
        >
          <RefreshCw size={14} />
        </button>
      </header>
      <p className={styles.intro}>
        {t(
          "localModels.intro",
          "One click: we check this machine, pick the model that fits, download it and connect it. Prompts stay on this computer — no account, no key, no per-token cost.",
        )}
      </p>

      {hardwareLine ? (
        <p className={styles.hardware}>
          <Cpu size={14} aria-hidden="true" />
          <span>{hardwareLine}</span>
        </p>
      ) : null}

      {loading && !snapshot ? (
        <p className={styles.status} role="status">
          {t("localModels.checking", "Checking this computer…")}
        </p>
      ) : null}

      {loadError && loadError !== UNAVAILABLE_MESSAGE ? (
        <div className={styles.alert} role="alert">
          <AlertCircle size={15} aria-hidden="true" />
          <span>{loadError}</span>
        </div>
      ) : null}

      {loadError === UNAVAILABLE_MESSAGE ? (
        <p className={styles.status} role="note">
          {t(
            "localModels.desktopOnly",
            "Local model setup runs in the Dirgha desktop app.",
          )}
        </p>
      ) : null}

      {phase === "ready" && readyInfo ? (
        <div className={styles.success} role="status">
          <CheckCircle2 size={18} aria-hidden="true" />
          <div>
            <strong>{t("localModels.readyTitle", "Local model ready")}</strong>
            <p>
              {t(
                "localModels.readyBody",
                "{{model}} runs on this computer and is now the default model. Works offline — no key, no per-token cost.",
                { model: readyInfo.modelId },
              )}
            </p>
          </div>
        </div>
      ) : null}

      {snapshot && plan && phase !== "ready" ? (
        <div className={styles.body}>
          {plan.kind === "ready" ? (
            <>
              <p className={styles.lead}>
                {t(
                  "localModels.alreadyInstalled",
                  "Ollama is running and {{model}} is already downloaded.",
                  { model: plan.installedModelId },
                )}
              </p>
              <div className={styles.actions}>
                <button
                  className={styles.primary}
                  type="button"
                  disabled={busy}
                  onClick={() =>
                    void connect(
                      "ollama",
                      plan.installedModelId,
                      plan.runtime.baseUrl,
                      plan.model?.label ?? plan.installedModelId,
                    )
                  }
                >
                  <CheckCircle2 size={15} aria-hidden="true" />
                  {phase === "connecting"
                    ? t("localModels.connecting", "Connecting…")
                    : t("localModels.useModel", "Use this model")}
                </button>
              </div>
            </>
          ) : null}

          {plan.kind === "pull" ? (
            <>
              <p className={styles.lead}>
                {t(
                  "localModels.pullLead",
                  "Ollama is running. {{model}} ({{size}}) is the best fit for this computer.",
                  {
                    model: (selectedSpec ?? plan.model).label,
                    size: formatModelSize(selectedSpec ?? plan.model),
                  },
                )}
              </p>
              <p className={styles.reason}>
                {recommendation?.reason ?? plan.recommendation.reason}
              </p>
              <ModelPicker
                alternatives={alternatives}
                selectedId={selectedSpec?.id ?? plan.model.id}
                hardware={snapshot.hardware}
                disabled={busy}
                onChange={setSelectedModelId}
              />
              <PullProgressBar progress={progress} active={phase === "pulling"} />
              <div className={styles.actions}>
                {selectedInstalled ? (
                  <button
                    className={styles.primary}
                    type="button"
                    disabled={busy}
                    onClick={() =>
                      void connect(
                        "ollama",
                        selectedInstalled.id,
                        plan.runtime.baseUrl,
                        selectedSpec?.label ?? selectedInstalled.id,
                      )
                    }
                  >
                    <CheckCircle2 size={15} aria-hidden="true" />
                    {phase === "connecting"
                      ? t("localModels.connecting", "Connecting…")
                      : t("localModels.useModel", "Use this model")}
                  </button>
                ) : (
                  <button
                    className={styles.primary}
                    type="button"
                    disabled={busy || !selectedSpec}
                    onClick={() =>
                      selectedSpec &&
                      void downloadAndConnect(selectedSpec, plan.runtime.baseUrl)
                    }
                  >
                    <Download size={15} aria-hidden="true" />
                    {phase === "pulling"
                      ? t("localModels.downloading", "Downloading…")
                      : phase === "connecting"
                        ? t("localModels.connecting", "Connecting…")
                        : t("localModels.downloadAndConnect", "Download & connect")}
                  </button>
                )}
                {phase === "pulling" ? (
                  <button
                    className={styles.secondary}
                    type="button"
                    onClick={() => void cancelPull()}
                  >
                    {t("localModels.cancel", "Cancel")}
                  </button>
                ) : null}
              </div>
            </>
          ) : null}

          {plan.kind === "start-ollama" ? (
            <>
              <p className={styles.lead}>
                {t(
                  "localModels.startLead",
                  "Ollama is installed but not running. Open the Ollama app, or run the command below, then re-check.",
                )}
              </p>
              <code className={styles.command}>ollama serve</code>
              <ModelPicker
                alternatives={alternatives}
                selectedId={selectedSpec?.id ?? plan.model.id}
                hardware={snapshot.hardware}
                disabled={busy}
                onChange={setSelectedModelId}
              />
              <div className={styles.actions}>
                <button
                  className={styles.primary}
                  type="button"
                  disabled={loading}
                  onClick={() => void refresh()}
                >
                  <RefreshCw size={15} aria-hidden="true" />
                  {t("localModels.recheck", "Re-check this computer")}
                </button>
              </div>
            </>
          ) : null}

          {plan.kind === "install-ollama" ? (
            <>
              <p className={styles.lead}>
                {t(
                  "localModels.installLead",
                  "Ollama is not installed. Install it (free), then re-check — Dirgha will download {{model}} ({{size}}) and connect it.",
                  {
                    model: (selectedSpec ?? plan.model).label,
                    size: formatModelSize(selectedSpec ?? plan.model),
                  },
                )}
              </p>
              <ModelPicker
                alternatives={alternatives}
                selectedId={selectedSpec?.id ?? plan.model.id}
                hardware={snapshot.hardware}
                disabled={busy}
                onChange={setSelectedModelId}
              />
              <div className={styles.actions}>
                <button
                  className={styles.primary}
                  type="button"
                  onClick={() => void openInstallPage()}
                >
                  <Download size={15} aria-hidden="true" />
                  {t("localModels.installOllama", "Install Ollama")}
                </button>
                <button
                  className={styles.secondary}
                  type="button"
                  disabled={loading}
                  onClick={() => void refresh()}
                >
                  <RefreshCw size={15} aria-hidden="true" />
                  {t("localModels.recheck", "Re-check this computer")}
                </button>
              </div>
            </>
          ) : null}

          {plan.kind === "connect-llamacpp" || plan.kind === "connect-lmstudio" ? (
            <>
              <p className={styles.lead}>
                {t(
                  "localModels.connectLead",
                  "{{runtime}} is serving {{model}} on {{baseUrl}}.",
                  {
                    runtime: plan.runtime.label,
                    model: plan.modelId,
                    baseUrl: plan.runtime.baseUrl,
                  },
                )}
              </p>
              <div className={styles.actions}>
                <button
                  className={styles.primary}
                  type="button"
                  disabled={busy}
                  onClick={() =>
                    void connect(
                      plan.runtime.id as LocalRuntimeId,
                      plan.modelId,
                      plan.runtime.baseUrl,
                      plan.model?.label ?? plan.modelId,
                    )
                  }
                >
                  <Server size={15} aria-hidden="true" />
                  {phase === "connecting"
                    ? t("localModels.connecting", "Connecting…")
                    : t("localModels.useModel", "Use this model")}
                </button>
              </div>
            </>
          ) : null}

          {plan.kind === "no-local-fit" ? (
            <>
              <p className={styles.lead}>{plan.recommendation.reason}</p>
              <div className={styles.actions}>
                {onUseCloudKey ? (
                  <button
                    className={styles.primary}
                    type="button"
                    onClick={onUseCloudKey}
                  >
                    {t("localModels.useCloudKey", "Use a cloud key instead")}
                  </button>
                ) : null}
              </div>
            </>
          ) : null}

          {actionError ? (
            <div className={styles.alert} role="alert">
              <AlertCircle size={15} aria-hidden="true" />
              <span>{actionError}</span>
            </div>
          ) : null}
        </div>
      ) : null}

      <p className={styles.note}>
        {t(
          "localModels.note",
          "Runs through Ollama on 127.0.0.1. Nothing leaves this computer.",
        )}
      </p>
    </section>
  );
}

function ModelPicker({
  alternatives,
  selectedId,
  hardware,
  disabled,
  onChange,
}: {
  alternatives: readonly LocalModelSpec[];
  selectedId: string;
  hardware: HardwareInfo;
  disabled: boolean;
  onChange(modelId: string): void;
}) {
  const { t } = useTranslation();
  if (alternatives.length <= 1) return null;
  return (
    <label className={styles.picker}>
      <span>{t("localModels.pickerLabel", "Model")}</span>
      <select
        value={selectedId}
        disabled={disabled}
        onChange={(event) => onChange(event.target.value)}
      >
        {alternatives.map((spec) => (
          <option key={spec.id} value={spec.id}>
            {spec.label} · {formatModelSize(spec)} · {fitLabel(fitLevel(spec, hardware))}
          </option>
        ))}
      </select>
    </label>
  );
}

function PullProgressBar({
  progress,
  active,
}: {
  progress: PullProgress | null;
  active: boolean;
}) {
  const { t } = useTranslation();
  if (!active) return null;
  const percent = progress?.percent ?? null;
  const bytes = pullBytesLabel(progress);
  return (
    <div className={styles.progress}>
      <div
        className={styles.progressTrack}
        role="progressbar"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={percent === null ? undefined : Math.round(percent)}
        aria-label={t("localModels.progressLabel", "Model download progress")}
      >
        <span
          className={styles.progressFill}
          style={{ width: `${percent ?? 0}%` }}
        />
      </div>
      <p role="status">
        {pullStatusLabel(progress)}
        {bytes ? ` · ${bytes}` : ""}
      </p>
    </div>
  );
}

export const LOCAL_MODEL_CATALOG_FOR_TESTS = LOCAL_MODEL_CATALOG;
