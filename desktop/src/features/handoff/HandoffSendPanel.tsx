/**
 * Send side of the handoff dialog: what the bundle will carry, then copy or
 * save. The bundle itself is built by the dialog; nothing here mutates it.
 *
 * Licensed under the Apache License, Version 2.0.
 */
import { Copy, Download, ShieldCheck } from "lucide-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";

import {
  handoffFilename,
  type SessionHandoffBundle,
} from "./handoffBundle";
import {
  byteSize,
  copyBundle,
  kib,
  messageOf,
  saveHandoffFile,
} from "./handoffActions";
import styles from "./HandoffDialog.module.css";

export interface HandoffSendPanelProps {
  bundle: SessionHandoffBundle | null;
  text: string | null;
  error: string | null;
  copyText?: (text: string) => Promise<void> | void;
  saveText?: (
    text: string,
    filename: string,
  ) => Promise<string | null | void> | string | null | void;
}

export function HandoffSendPanel({
  bundle,
  text,
  error,
  copyText,
  saveText,
}: HandoffSendPanelProps) {
  const { t } = useTranslation();
  const [notice, setNotice] = useState<string | null>(null);
  const [failure, setFailure] = useState<string | null>(null);

  if (error) {
    return (
      <p className={styles.alert} role="alert">
        {error}
      </p>
    );
  }
  if (!bundle) return null;

  const copy = async () => {
    if (!text) return;
    setNotice(null);
    setFailure(null);
    try {
      await copyBundle(text, copyText);
      setNotice(
        t(
          "handoff.copied",
          "Bundle copied. Paste it on the other device's Continue screen.",
        ),
      );
    } catch (cause) {
      setFailure(messageOf(cause));
    }
  };

  const save = async () => {
    if (!text) return;
    setNotice(null);
    setFailure(null);
    try {
      const filename = handoffFilename(bundle);
      let savedPath: string | null = null;
      if (saveText) {
        const chosen = await saveText(text, filename);
        savedPath = typeof chosen === "string" && chosen.length > 0 ? chosen : null;
      } else {
        const result = await saveHandoffFile(text, filename);
        if (result.cancelled) return;
        savedPath = result.path;
      }
      setNotice(
        savedPath
          ? t("handoff.savedPath", "Saved to {{path}}.", { path: savedPath })
          : t("handoff.saved", "Saved {{filename}}.", { filename }),
      );
    } catch (cause) {
      setFailure(messageOf(cause));
    }
  };

  return (
    <>
      <dl className={styles.summary}>
        <div>
          <dt>{t("handoff.session", "Session")}</dt>
          <dd>{bundle.session.title || bundle.session.threadId}</dd>
        </div>
        <div>
          <dt>{t("handoff.workspace", "Workspace")}</dt>
          <dd>{bundle.workspace.displayName || bundle.workspace.path}</dd>
        </div>
        <div>
          <dt>{t("handoff.model", "Model")}</dt>
          <dd>{bundle.session.model ?? t("handoff.modelDefault", "Model default")}</dd>
        </div>
        <div>
          <dt>{t("handoff.messages", "Messages")}</dt>
          <dd>{bundle.messages.length}</dd>
        </div>
        <div>
          <dt>{t("handoff.size", "Bundle size")}</dt>
          <dd>{kib(byteSize(text ?? ""))}</dd>
        </div>
      </dl>
      {bundle.redactions > 0 ? (
        <p className={styles.note}>
          <ShieldCheck size={14} />
          {t(
            "handoff.redacted",
            "{{count}} credential-like value(s) were replaced with [redacted].",
            { count: bundle.redactions },
          )}
        </p>
      ) : null}
      {bundle.truncated > 0 ? (
        <p className={styles.note}>
          {t(
            "handoff.truncated",
            "{{count}} older message(s) were left out to keep the bundle small.",
            { count: bundle.truncated },
          )}
        </p>
      ) : null}
      <div className={styles.actions}>
        <button type="button" onClick={() => void copy()}>
          <Copy size={14} />
          {t("handoff.copy", "Copy bundle")}
        </button>
        <button type="button" onClick={() => void save()}>
          <Download size={14} />
          {t("handoff.save", "Save .json")}
        </button>
      </div>
      {failure ? (
        <p className={styles.alert} role="alert">
          {failure}
        </p>
      ) : notice ? (
        <p className={styles.notice} role="status">
          {notice}
        </p>
      ) : null}
    </>
  );
}
