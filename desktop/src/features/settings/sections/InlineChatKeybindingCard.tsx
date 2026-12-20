/**
 * The inline chat chord, machine-local (localStorage) and applied at once.
 *
 * Capture is one read-only input: focus it, press the chord, done. Only
 * chords with Mod or Alt are accepted, so a bare letter can never swallow
 * typing in the editor.
 */

import { useState } from "react";
import { useTranslation } from "react-i18next";

import { modKey } from "../../../platform/modKey";
import {
  bindingFromKeyEvent,
  formatInlineChatKeybinding,
  useInlineChatKeybinding,
} from "../../workbench/inlineChat/keybinding";
import styles from "../../management/ManagementWorkspace.module.css";

export function InlineChatKeybindingCard() {
  const { binding, setBinding, resetBinding } = useInlineChatKeybinding();
  const { t } = useTranslation();
  const [recording, setRecording] = useState(false);
  const label = formatInlineChatKeybinding(binding, modKey());

  return (
    <section className={styles.formCard}>
      <header>
        <div>
          <h2>{t("settings.inlineChat.title", "Inline chat shortcut")}</h2>
        </div>
      </header>
      <div className={styles.formGrid}>
        <label>
          {t("settings.inlineChat.label", "Shortcut in the editor")}
          <input
            readOnly
            value={
              recording
                ? t("settings.inlineChat.recording", "Press a chord…")
                : label
            }
            aria-label={t(
              "settings.inlineChat.capture",
              "Inline chat shortcut, press to change",
            )}
            onFocus={() => setRecording(true)}
            onBlur={() => setRecording(false)}
            onKeyDown={(event) => {
              if (!recording) return;
              event.preventDefault();
              event.stopPropagation();
              if (event.key === "Escape") {
                setRecording(false);
                event.currentTarget.blur();
                return;
              }
              const next = bindingFromKeyEvent(event.nativeEvent);
              if (next) {
                setBinding(next);
                setRecording(false);
              }
            }}
          />
        </label>
      </div>
      <p className={styles.note}>
        {t(
          "settings.inlineChat.note",
          "Applies inside the editor workbench on this machine; the command palette keeps its own shortcut elsewhere.",
        )}{" "}
        <button type="button" onClick={resetBinding}>
          {t("settings.inlineChat.reset", "Reset")}
        </button>
      </p>
    </section>
  );
}
