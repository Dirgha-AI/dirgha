/**
 * The consent dialog shown before an extension is enabled.
 *
 * It lists every capability the manifest requested, with a plain description
 * and a risk word, and states where the code runs. Enabling sends exactly this
 * list back to the host; a permission the prompt cannot describe never gets
 * this far, because the manifest parser refuses it first.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { ShieldQuestion } from "lucide-react";
import { useId, useRef } from "react";
import { useTranslation } from "react-i18next";

import { Dialog } from "../../../components/Dialog";
import { BusyButton } from "../../../components/BusyButton";
import {
  capabilityDescription,
  capabilityLabel,
  capabilityRisk,
  capabilityRiskLabel,
} from "./extensionPresentation";
import type { InstalledExtension } from "./extensionRegistry";
import styles from "./ExtensionPermissionPrompt.module.css";

interface ExtensionPermissionPromptProps {
  extension: InstalledExtension;
  busy: boolean;
  onCancel(): void;
  onConfirm(): void | Promise<unknown>;
}

export function ExtensionPermissionPrompt({
  extension,
  busy,
  onCancel,
  onConfirm,
}: ExtensionPermissionPromptProps) {
  const { t } = useTranslation();
  const titleId = useId();
  const cancelRef = useRef<HTMLButtonElement | null>(null);
  return (
    <Dialog
      role="alertdialog"
      className={styles.dialog}
      backdropClassName={styles.backdrop}
      labelledBy={titleId}
      closeOnBackdrop
      busy={busy}
      initialFocus={cancelRef}
      onClose={onCancel}
    >
      <header className={styles.header}>
        <ShieldQuestion size={20} aria-hidden="true" />
        <h2 id={titleId}>
          {t("extensions.permissions.title", "Allow “{{name}}” to run?", {
            name: extension.name,
          })}
        </h2>
      </header>
      <p className={styles.intro}>
        {t(
          "extensions.permissions.intro",
          "Enabling “{{name}}” {{version}} lets it use these capabilities:",
          { name: extension.name, version: extension.version },
        )}
      </p>
      {extension.capabilities.length > 0 ? (
        <ul className={styles.capabilities}>
          {extension.capabilities.map((capability) => (
            <li key={capability} data-risk={capabilityRisk(capability)}>
              <div className={styles.capabilityHead}>
                <strong>{capabilityLabel(capability, t)}</strong>
                <span>{capabilityRiskLabel(capabilityRisk(capability), t)}</span>
              </div>
              <p>{capabilityDescription(capability, t)}</p>
            </li>
          ))}
        </ul>
      ) : (
        <p className={styles.intro}>
          {t(
            "extensions.permissions.none",
            "This extension requests no capabilities.",
          )}
        </p>
      )}
      <p className={styles.note}>
        {t(
          "extensions.permissions.note",
          "Extension code runs in the Dirgha host, never in this window. You can disable it again at any time.",
        )}
      </p>
      <footer className={styles.actions}>
        <BusyButton
          ref={cancelRef}
          className={styles.cancel}
          busy={busy}
          onAsync={onCancel}
        >
          {t("extensions.permissions.cancel", "Cancel")}
        </BusyButton>
        <BusyButton
          className={styles.confirm}
          busy={busy}
          onAsync={onConfirm}
        >
          {t("extensions.permissions.enable", "Enable extension")}
        </BusyButton>
      </footer>
    </Dialog>
  );
}
