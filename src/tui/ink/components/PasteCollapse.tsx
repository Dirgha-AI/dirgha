/**
 * Paste-collapse rendering for InputBox.
 *
 * The detection and threshold model lives in `src/tui/paste-collapse.ts`
 * (pure, so the config loader can validate it without loading Ink); this
 * file re-exports it for the input layer and renders the collapsed view.
 *
 * The real content lives in the backing buffer passed to `onSubmit`, so
 * Enter still submits the full text — only the rendering is collapsed.
 */

import * as React from "react";
import { Box, Text } from "ink";
import type { Palette } from "../../theme.js";
import type { PasteSegment } from "../../paste-collapse.js";

export {
  countLines,
  DEFAULT_PASTE_THRESHOLDS,
  detectPaste,
  PASTE_CHAR_THRESHOLD,
  PASTE_CHAR_THRESHOLD_MAX,
  PASTE_LINE_THRESHOLD,
  PASTE_LINE_THRESHOLD_MAX,
  resolvePasteThresholds,
  type PasteSegment,
  type PasteThresholds,
} from "../../paste-collapse.js";

export interface PasteCollapseViewProps {
  value: string;
  segment: PasteSegment;
  expanded: boolean;
  palette: Palette;
}

/**
 * Renders the buffer with the pasted region collapsed behind a
 * placeholder when `expanded` is false. Always renders a small
 * hint so the user knows Ctrl+E toggles it.
 */
export function PasteCollapseView(
  props: PasteCollapseViewProps,
): React.JSX.Element {
  const { value, segment, expanded, palette } = props;
  if (expanded) {
    const lineLabel = segment.lines === 1 ? "1 line" : `${segment.lines} lines`;
    return (
      <Box flexDirection="column">
        <Text>{value}</Text>
        <Text color={palette.text.secondary} dimColor>
          [Pasted {lineLabel} preview · ⌫ delete · Ctrl+E collapse]
        </Text>
      </Box>
    );
  }
  const before = value.slice(0, segment.start);
  const after = value.slice(segment.end);
  const lineLabel = segment.lines === 1 ? "1 line" : `${segment.lines} lines`;
  return (
    <Box flexDirection="row" flexWrap="wrap">
      <Text>{before}</Text>
      <Text color={palette.status.warning}>
        [Pasted {lineLabel}]
      </Text>
      <Text>{after}</Text>
      <Text color={palette.text.secondary} dimColor>
        {" "}
        · ⌫ delete · Ctrl+E preview
      </Text>
    </Box>
  );
}
