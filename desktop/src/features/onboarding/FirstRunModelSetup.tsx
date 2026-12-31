import { useState } from "react";
import { useTranslation } from "react-i18next";

import { connectionErrorText } from "../../app/errorText";
import type { CatalogModel, ConnectionMutation } from "../../generated/app-server";
import type { ClientRuntime } from "../../rpc/contracts";
import type { ConnectionCatalogController } from "../settings/useConnectionCatalog";
import styles from "./FirstRunModelSetup.module.css";

interface FirstRunModelSetupProps {
  runtime: ClientRuntime;
  controller: ConnectionCatalogController;
  /** Provider template to start on (the Session's blocked connection). */
  initialTemplate?: string;
  onSaved(connectionId: string, modelId: string): void;
}

/** First-run model setup: provider → key → test → pick → save, in one place. */
export function FirstRunModelSetup({ runtime, controller, initialTemplate = "", onSaved }: FirstRunModelSetupProps) {
  const { t } = useTranslation();
  const templates = (controller.catalog?.templates ?? []).filter((tpl) => !tpl.local);
  const [name, setName] = useState(() => (templates.some((tpl) => tpl.name === initialTemplate) ? initialTemplate : ""));
  const [apiKey, setApiKey] = useState("");
  const [apiBase, setApiBase] = useState("");
  const [models, setModels] = useState<CatalogModel[]>([]);
  const [modelId, setModelId] = useState("");
  const [busy, setBusy] = useState<"test" | "save" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const template = templates.find((tpl) => tpl.name === name) ?? null;
  const existing = controller.catalog?.connections.find((c) => c.id === name || c.providerName === name);
  const connectionId = existing?.id ?? name;

  const mutation = (): ConnectionMutation | null =>
    template && {
      id: connectionId,
      label: template.label,
      template: template.name,
      adapter: template.adapter === "anthropic" ? "anthropic" : "openai_compat",
      apiBase: (template.requiresApiBase ? apiBase.trim() : template.defaultApiBase) ?? null,
      modelCatalog: "auto",
      auth: "api_key",
      enabled: true,
      ...(apiKey.trim() ? { apiKey: apiKey.trim() } : {}),
    };

  const failureText = (cause: unknown) => {
    const raw = cause instanceof Error ? cause.message : String(cause);
    return connectionErrorText(raw, { label: template?.label ?? null, apiBase: template?.defaultApiBase ?? null, local: false }, t);
  };

  const testConnection = async () => {
    const connection = mutation();
    if (!connection) return;
    setBusy("test");
    setError(null);
    setModels([]);
    setModelId("");
    try {
      const result = await controller.discover({ connection });
      setModels(result.models);
      if (!result.models.length) setError(result.error ? failureText(result.error) : t("modelSetup.noModels", "The provider listed no models."));
    } catch (cause) {
      setError(failureText(cause));
    } finally {
      setBusy(null);
    }
  };

  const save = async () => {
    const connection = mutation();
    if (!connection || !modelId) return;
    setBusy("save");
    setError(null);
    try {
      await controller.upsert(connection);
      await runtime.request("settings/update", {
        patch: { agents: { defaults: { provider: "auto", connection: connection.id, model: modelId } } },
      });
      onSaved(connection.id, modelId);
    } catch (cause) {
      setError(failureText(cause));
    } finally {
      setBusy(null);
    }
  };

  return (
    <form className={styles.setup} onSubmit={(event) => { event.preventDefault(); void save(); }}>
      <label className={styles.field}>
        {t("modelSetup.provider", "Provider")}
        <select value={name} onChange={(event) => { setName(event.target.value); setModels([]); setModelId(""); setError(null); }}>
          <option value="">{t("modelSetup.chooseProvider", "Choose a provider")}</option>
          {templates.map((tpl) => <option key={tpl.name} value={tpl.name}>{tpl.label}</option>)}
        </select>
      </label>
      {template?.requiresApiBase ? (
        <label className={styles.field}>
          {t("modelSetup.apiBase", "API endpoint")}
          <input value={apiBase} placeholder={template.defaultApiBase ?? "https://"} onChange={(event) => setApiBase(event.target.value)} />
        </label>
      ) : null}
      {template ? (
        <label className={styles.field}>
          {t("modelSetup.apiKey", "API key")}
          <input type="password" autoComplete="off" value={apiKey} onChange={(event) => setApiKey(event.target.value)} />
        </label>
      ) : null}
      {template ? (
        <button type="button" onClick={() => void testConnection()} disabled={busy !== null || !apiKey.trim()}>
          {busy === "test" ? t("modelSetup.testing", "Testing…") : t("modelSetup.test", "Test connection")}
        </button>
      ) : null}
      {models.length > 0 ? (
        <label className={styles.field}>
          {t("modelSetup.model", "Model")}
          <select value={modelId} onChange={(event) => setModelId(event.target.value)}>
            <option value="">{t("modelSetup.chooseModel", "Choose a model")}</option>
            {models.map((model) => <option key={model.id} value={model.id}>{model.name || model.id}</option>)}
          </select>
        </label>
      ) : null}
      {modelId ? (
        <button type="submit" disabled={busy !== null}>
          {busy === "save" ? t("modelSetup.saving", "Saving…") : t("modelSetup.save", "Save model")}
        </button>
      ) : null}
      {error ? <p className={styles.error} role="alert">{error}</p> : null}
    </form>
  );
}
