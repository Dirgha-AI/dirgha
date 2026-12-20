/**
 * Receive side of the handoff dialog: paste or open one JSON document, validate
 * it, preview what it carries, and only then offer a local continuation.
 *
 * A rejected document leaves the dialog usable and never reaches `onContinue`.
 *
 * Licensed under the Apache License, Version 2.0.
 */
import { ArrowRightLeft, Copy, FileJson } from "lucide-react";
import { useRef, useState } from "react";
import { useTranslation } from "react-i18next";

import {
  serializeSessionHandoff,
  validateSessionHandoff,
  type HandoffValidation,
  type SessionHandoffBundle,
} from "./handoffBundle";
import { copyBundle, messageOf, ROLE_LABEL } from "./handoffActions";
import styles from "./HandoffDialog.module.css";

export interface HandoffReceivePanelProps {
  copyText?: (text: string) => Promise<void> | void;
  onContinue?: (bundle: SessionHandoffBundle) => void | Promise<void>;
  busy: boolean;
  onBusyChange(busy: boolean): void;
}

export function HandoffReceivePanel({
  copyText,
  onContinue,
  busy,
  onBusyChange,
}: HandoffReceivePanelProps) {
  const { t } = useTranslation();
  const [importText, setImportText] = useState("");
  const [result, setResult] = useState<HandoffValidation | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const fileRef = useRef<HTMLInputElement | null>(null);

  const check = (text: string) => {
    setResult(validateSessionHandoff(text));
    setNotice(null);
    setError(null);
  };

  const readFile = async (file: File | null | undefined) => {
    setResult(null);
    setNotice(null);
    setError(null);
    if (!file) return;
    try {
      const text = await file.text();
      setImportText(text);
      check(text);
    } catch (cause) {
      setError(messageOf(cause));
    }
  };

  const cont = async (bundle: SessionHandoffBundle) => {
    if (!onContinue || busy) return;
    onBusyChange(true);
    setError(null);
    try {
      await onContinue(bundle);
    } catch (cause) {
      setError(messageOf(cause));
    } finally {
      onBusyChange(false);
    }
  };

  const valid = result?.ok === true ? result.bundle : null;

  return (
    <>
      <label className={styles.field} htmlFor="handoff-import">
        <span>{t("handoff.paste", "Handoff JSON")}</span>
        <textarea
          id="handoff-import"
          value={importText}
          placeholder='{"format":"dirgha.session-handoff","schemaVersion":1,…}'
          spellCheck={false}
          onChange={(event) => {
            setImportText(event.target.value);
            setResult(null);
            setNotice(null);
            setError(null);
          }}
        />
      </label>
      <div className={styles.importRow}>
        <button type="button" onClick={() => fileRef.current?.click()}>
          <FileJson size={14} />
          {t("handoff.openFile", "Open a handoff file")}
        </button>
        <input
          ref={fileRef}
          className={styles.fileInput}
          type="file"
          accept="application/json,.json"
          aria-label={t("handoff.fileLabel", "Handoff bundle file")}
          onChange={(event) => {
            void readFile(event.target.files?.[0]);
            event.target.value = "";
          }}
        />
        <button
          type="button"
          disabled={!importText.trim()}
          onClick={() => check(importText)}
        >
          {t("handoff.validate", "Check handoff")}
        </button>
      </div>

      {result && !result.ok ? (
        <p className={styles.alert} role="alert">
          {result.message}
        </p>
      ) : null}
      {error ? (
        <p className={styles.alert} role="alert">
          {error}
        </p>
      ) : null}

      {valid ? (
        <>
          <dl className={styles.summary}>
            <div>
              <dt>{t("handoff.session", "Session")}</dt>
              <dd>{valid.session.title || valid.session.threadId}</dd>
            </div>
            <div>
              <dt>{t("handoff.workspace", "Workspace")}</dt>
              <dd>{valid.workspace.displayName || valid.workspace.path}</dd>
            </div>
            <div>
              <dt>{t("handoff.exportedAt", "Exported")}</dt>
              <dd>{valid.createdAt}</dd>
            </div>
            <div>
              <dt>{t("handoff.messages", "Messages")}</dt>
              <dd>{valid.messages.length}</dd>
            </div>
          </dl>
          {valid.messages.length > 0 ? (
            <ul
              className={styles.preview}
              aria-label={t("handoff.preview", "Carried messages")}
            >
              {valid.messages.slice(-4).map((entry, index) => (
                <li key={`${entry.itemId ?? entry.turnId ?? index}`}>
                  <span>{ROLE_LABEL[entry.role] ?? entry.role}</span>
                  <p>
                    {entry.text.length > 240
                      ? `${entry.text.slice(0, 240)}…`
                      : entry.text}
                  </p>
                </li>
              ))}
            </ul>
          ) : null}
          <div className={styles.actions}>
            {onContinue ? (
              <button type="button" disabled={busy} onClick={() => void cont(valid)}>
                <ArrowRightLeft size={14} />
                {t("handoff.continue", "Start a Session from this handoff")}
              </button>
            ) : null}
            <button
              type="button"
              onClick={() => {
                setError(null);
                setNotice(null);
                void (async () => {
                  try {
                    const text = serializeSessionHandoff(valid);
                    await copyBundle(text, copyText);
                    setNotice(
                      t("handoff.copiedValidated", "Validated bundle copied."),
                    );
                  } catch (cause) {
                    setError(messageOf(cause));
                  }
                })();
              }}
            >
              <Copy size={14} />
              {t("handoff.copyValidated", "Copy validated bundle")}
            </button>
          </div>
        </>
      ) : null}

      {notice ? (
        <p className={styles.notice} role="status">
          {notice}
        </p>
      ) : null}
    </>
  );
}
