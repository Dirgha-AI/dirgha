import { useEffect, useRef, useState, type FormEvent } from "react";
import { useTranslation } from "react-i18next";

import { Dialog } from "../../components/Dialog";
import styles from "./RenameThreadDialog.module.css";

export interface RenameThreadDialogProps {
  currentTitle: string;
  busy?: boolean;
  onCancel(): void;
  onSubmit(title: string): void | Promise<void>;
}

/** Focused rename prompt for the command palette's rename action. */
export function RenameThreadDialog({
  currentTitle,
  busy = false,
  onCancel,
  onSubmit,
}: RenameThreadDialogProps) {
  const { t } = useTranslation();
  const inputRef = useRef<HTMLInputElement | null>(null);
  const [title, setTitle] = useState(currentTitle);

  useEffect(() => {
    const input = inputRef.current;
    if (!input) return;
    input.focus();
    input.select();
  }, []);

  const trimmed = title.trim();

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (!trimmed || busy) return;
    void onSubmit(trimmed);
  };

  return (
    <Dialog
      as="form"
      className={styles.dialog}
      label={t("session.renameTitle", "Rename Session")}
      busy={busy}
      onClose={onCancel}
      onSubmit={submit}
    >
      <h2>{t("session.renameTitle", "Rename Session")}</h2>
      <label className={styles.field}>
        <span>{t("session.renameLabel", "Session title")}</span>
        <input
          ref={inputRef}
          value={title}
          onChange={(event) => setTitle(event.target.value)}
          maxLength={200}
          spellCheck={false}
        />
      </label>
      <div className={styles.actions}>
        <button type="button" onClick={onCancel} disabled={busy}>
          {t("session.cancel", "Cancel")}
        </button>
        <button type="submit" disabled={!trimmed || busy}>
          {t("session.rename", "Rename")}
        </button>
      </div>
    </Dialog>
  );
}
