import { useSyncExternalStore } from "react";
import { Rows3 } from "lucide-react";
import { useTranslation } from "react-i18next";

import { effectiveKeybinding } from "../../app/settings/keybindings";
import { subscribeToDesktopSettings } from "../../app/settings/store";
import {
  transcriptModes,
  type TranscriptMode,
} from "../thread/transcriptMode";
import styles from "./TranscriptModePicker.module.css";

/** The command this control's hint advertises (the registry id). */
const CYCLE_COMMAND = "view.transcript-cycle";

interface TranscriptModePickerProps {
  mode: TranscriptMode;
  onChange(mode: TranscriptMode): void;
}

/**
 * The cycle command's current chord in display form (`Ctrl+O` on Windows and
 * Linux, `⌘⇧O` on macOS), or undefined when the command has no binding.
 *
 * The hint is read through the settings store rather than written into the
 * tooltip: the chord is a preference, so a remap in Settings must show up here
 * immediately, and the label must never advertise a key the dispatcher no
 * longer honours. `useSyncExternalStore` re-reads on every write the store
 * announces, so no remount or restart is needed.
 */
function useCycleChord(): string | undefined {
  return useSyncExternalStore(
    subscribeToDesktopSettings,
    () => effectiveKeybinding(CYCLE_COMMAND),
    () => effectiveKeybinding(CYCLE_COMMAND),
  );
}

export function TranscriptModePicker({
  mode,
  onChange,
}: TranscriptModePickerProps) {
  const { t } = useTranslation();
  const chord = useCycleChord();
  // The label carries no chord of its own: the shortcut is appended from the
  // effective binding, so a translation can never pin an outdated key.
  const label = t("composer.transcript.label", "Transcript detail");
  return (
    <label
      className={styles.picker}
      title={chord ? `${label} · ${chord}` : label}
    >
      <Rows3 size={12} aria-hidden="true" />
      <select
        aria-label={label}
        value={mode}
        onChange={(event) => onChange(event.target.value as TranscriptMode)}
      >
        {transcriptModes.map((value) => (
          <option key={value} value={value}>
            {t(
              `composer.transcript.${value}`,
              value[0].toUpperCase() + value.slice(1),
            )}
          </option>
        ))}
      </select>
    </label>
  );
}
