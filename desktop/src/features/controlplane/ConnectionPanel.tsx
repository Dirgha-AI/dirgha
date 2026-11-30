import { Eye, EyeOff, PlugZap, ShieldCheck, Trash2, X } from "lucide-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";

import page from "../management/ManagementWorkspace.module.css";
import {
  CONTROL_PLANE_DEFAULT_URL,
  maskToken,
  normalizeBaseUrl,
  type ControlPlaneAuthMode,
  type ControlPlaneConnection,
} from "./controlPlaneConnection";
import styles from "./ControlPlane.module.css";

interface ConnectionPanelProps {
  connection: ControlPlaneConnection;
  onSave(connection: ControlPlaneConnection): void;
  onForget(): void;
  onClose?(): void;
  busy?: boolean;
}

export function ConnectionPanel({
  connection,
  onSave,
  onForget,
  onClose,
  busy = false,
}: ConnectionPanelProps) {
  const { t } = useTranslation();
  const [baseUrl, setBaseUrl] = useState(connection.baseUrl);
  const [token, setToken] = useState(connection.token);
  const [authMode, setAuthMode] = useState<ControlPlaneAuthMode>(connection.authMode);
  const [reveal, setReveal] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = () => {
    const normalized = normalizeBaseUrl(baseUrl);
    if (authMode === "token" && !normalized) {
      setError(
        t(
          "controlPlane.connection.urlRequired",
          "Enter the control plane address, for example http://127.0.0.1:4100.",
        ),
      );
      return;
    }
    if (authMode === "token" && !token.trim()) {
      setError(
        t(
          "controlPlane.connection.tokenRequired",
          "Paste a drg_live_ API token minted for this workspace.",
        ),
      );
      return;
    }
    setError(null);
    onSave({
      baseUrl: normalized,
      authMode,
      token: authMode === "token" ? token.trim() : "",
      workspaceId: connection.workspaceId,
    });
  };

  return (
    <section className={styles.setup} aria-labelledby="cp-connection-title">
      <header className={styles.setupHeader}>
        <div>
          <p className={page.eyebrow}>
            {t("controlPlane.connection.eyebrow", "Control plane connection")}
          </p>
          <h2 id="cp-connection-title">
            {t("controlPlane.connection.title", "Point the workbench at a control plane")}
          </h2>
          <p>
            {t(
              "controlPlane.connection.description",
              "The address and token stay in this app's own settings. They are never written into the project folder, a commit, or a log line.",
            )}
          </p>
        </div>
        {onClose ? (
          <button className={page.secondaryButton} type="button" onClick={onClose}>
            <X size={14} />
            {t("controlPlane.connection.close", "Close")}
          </button>
        ) : null}
      </header>

      <div className={styles.formGrid}>
        <label className={styles.field}>
          <span>{t("controlPlane.connection.baseUrl", "Base URL")}</span>
          <input
            value={baseUrl}
            onChange={(event) => setBaseUrl(event.target.value)}
            placeholder={CONTROL_PLANE_DEFAULT_URL}
            spellCheck={false}
            autoComplete="off"
            onKeyDown={(event) => {
              if (event.key === "Enter") submit();
            }}
          />
          <small>
            {t("controlPlane.connection.baseUrlHint", "Leave empty to use this page's own origin.")}
          </small>
        </label>

        <fieldset className={styles.field}>
          <legend>{t("controlPlane.connection.auth", "Credential")}</legend>
          <div className={styles.segmented} role="radiogroup">
            <button
              type="button"
              role="radio"
              aria-checked={authMode === "token"}
              data-active={authMode === "token"}
              onClick={() => setAuthMode("token")}
            >
              <PlugZap size={14} />
              {t("controlPlane.connection.tokenMode", "API token")}
            </button>
            <button
              type="button"
              role="radio"
              aria-checked={authMode === "session"}
              data-active={authMode === "session"}
              onClick={() => setAuthMode("session")}
            >
              <ShieldCheck size={14} />
              {t("controlPlane.connection.sessionMode", "Sign-in session")}
            </button>
          </div>
          <small>
            {authMode === "token"
              ? t(
                  "controlPlane.connection.tokenHint",
                  "Sent as Authorization: Bearer. The token is masked here and never logged.",
                )
              : t(
                  "controlPlane.connection.sessionHint",
                  "Uses the console's HttpOnly cookie, so the base URL must be empty and this page served from the control plane.",
                )}
          </small>
        </fieldset>

        {authMode === "token" ? (
          <label className={styles.field}>
            <span>{t("controlPlane.connection.token", "drg_live_ token")}</span>
            <div className={styles.tokenRow}>
              <input
                type={reveal ? "text" : "password"}
                value={token}
                onChange={(event) => setToken(event.target.value)}
                placeholder="drg_live_…"
                spellCheck={false}
                autoComplete="off"
                aria-describedby="cp-token-hint"
              />
              <button
                type="button"
                className={styles.iconButton}
                onClick={() => setReveal((current) => !current)}
                aria-label={
                  reveal
                    ? t("controlPlane.connection.hideToken", "Hide token")
                    : t("controlPlane.connection.showToken", "Reveal token")
                }
                title={
                  reveal
                    ? t("controlPlane.connection.hideToken", "Hide token")
                    : t("controlPlane.connection.showToken", "Reveal token")
                }
              >
                {reveal ? <EyeOff size={14} /> : <Eye size={14} />}
              </button>
            </div>
            <small id="cp-token-hint">
              {connection.token
                ? t("controlPlane.connection.storedToken", "A token is stored: {{masked}}", {
                    masked: maskToken(connection.token),
                  })
                : t("controlPlane.connection.noToken", "No token stored yet.")}
            </small>
          </label>
        ) : null}
      </div>

      {error ? (
        <p className={page.errorBanner} role="alert">
          {error}
        </p>
      ) : null}

      <div className={page.formActions}>
        <button
          className={page.primaryButton}
          type="button"
          disabled={busy}
          onClick={submit}
        >
          {t("controlPlane.connection.save", "Save and connect")}
        </button>
        <button
          className={page.secondaryButton}
          type="button"
          onClick={() => {
            setToken("");
            onForget();
          }}
        >
          <Trash2 size={14} />
          {t("controlPlane.connection.forget", "Forget connection")}
        </button>
      </div>
    </section>
  );
}
