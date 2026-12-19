/**
 * Resolved input-layer configuration: mouse/scroll tuning, paste
 * placeholder threshold, bracketed-paste toggle and external-editor
 * override.
 */

import {
  DEFAULT_MOUSE_CONFIG,
  resolveMouseConfig,
  type MouseConfig,
} from "./mouse.js";

export const DEFAULT_PASTE_THRESHOLD_BYTES = 8 * 1024;

export interface DirghaInputConfig {
  mouse: MouseConfig;
  /** Pastes larger than this many UTF-8 bytes collapse to a placeholder. */
  pasteThresholdBytes: number;
  /** Advertise bracketed-paste mode to the terminal (default true). */
  bracketedPaste: boolean;
  /** Optional editor command override; falls back to $VISUAL / $EDITOR. */
  externalEditor?: string;
}

export interface DirghaInputConfigInput {
  mouse?: Partial<MouseConfig>;
  pasteThresholdBytes?: number;
  bracketedPaste?: boolean;
  externalEditor?: string;
}

export const DEFAULT_INPUT_CONFIG: DirghaInputConfig = {
  mouse: { ...DEFAULT_MOUSE_CONFIG },
  pasteThresholdBytes: DEFAULT_PASTE_THRESHOLD_BYTES,
  bracketedPaste: true,
};

export function resolveInputConfig(
  partial?: DirghaInputConfigInput | null,
): DirghaInputConfig {
  if (!partial || typeof partial !== "object") {
    return {
      ...DEFAULT_INPUT_CONFIG,
      mouse: { ...DEFAULT_INPUT_CONFIG.mouse },
    };
  }
  const threshold = partial.pasteThresholdBytes;
  const pasteThresholdBytes =
    typeof threshold === "number" &&
    Number.isFinite(threshold) &&
    threshold >= 1
      ? Math.round(threshold)
      : DEFAULT_PASTE_THRESHOLD_BYTES;
  return {
    mouse: resolveMouseConfig(partial.mouse),
    pasteThresholdBytes,
    bracketedPaste: partial.bracketedPaste !== false,
    ...(typeof partial.externalEditor === "string" &&
    partial.externalEditor.trim() !== ""
      ? { externalEditor: partial.externalEditor }
      : {}),
  };
}
