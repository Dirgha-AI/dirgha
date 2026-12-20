import { useCallback, useEffect, useState } from "react";

import {
  TRANSCRIPT_MODES,
  settingDefault,
  type TranscriptMode,
} from "../../app/settings/schema";
import {
  readSetting,
  readStoredSetting,
  writeSetting,
} from "../../app/settings/store";
import { matchesKeybinding } from "../../app/settings/keybindings";

export type { TranscriptMode };

export const transcriptModes: readonly TranscriptMode[] = TRANSCRIPT_MODES;

const TRANSCRIPT_COMMAND_ID = "view.transcript-cycle";

function initialMode(): TranscriptMode {
  try {
    // Unset means "normal"; the schema validates whatever was stored.
    return (
      readStoredSetting<TranscriptMode>("transcript.mode") ??
      settingDefault<TranscriptMode>("transcript.mode")
    );
  } catch {
    return "normal";
  }
}

export function nextTranscriptMode(mode: TranscriptMode): TranscriptMode {
  const index = transcriptModes.indexOf(mode);
  return transcriptModes[(index + 1) % transcriptModes.length];
}

export function useTranscriptMode() {
  const [mode, setMode] = useState<TranscriptMode>(initialMode);

  const selectMode = useCallback((next: TranscriptMode) => {
    setMode(next);
    try {
      writeSetting("transcript.mode", next);
    } catch {
      // Private storage modes may reject writes; the in-memory choice remains.
    }
  }, []);

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      // The chord is whatever the keybinding editor resolved for this command,
      // so remapping it in Settings moves both the palette hint and this
      // listener instead of leaving one behind.
      if (!matchesKeybinding(event, TRANSCRIPT_COMMAND_ID)) return;
      event.preventDefault();
      setMode((current) => {
        const next = nextTranscriptMode(current);
        try {
          writeSetting("transcript.mode", next);
        } catch {
          // Keep the active UI responsive even when storage is unavailable.
        }
        return next;
      });
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, []);

  return { mode, selectMode };
}

/** Read-only accessor for non-React callers (tests, diagnostics). */
export function currentTranscriptMode(): TranscriptMode {
  try {
    return readSetting<TranscriptMode>("transcript.mode");
  } catch {
    return "normal";
  }
}
