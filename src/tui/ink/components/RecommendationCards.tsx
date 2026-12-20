/**
 * RecommendationCards — deterministic next-step suggestions shown after a
 * turn ends. Selection is keyboard driven: Tab/Shift+Tab cycles, Enter on
 * an empty input accepts, Esc dismisses. The cards never call a model.
 */

import * as React from 'react';
import { Box, Text } from 'ink';
import { useTheme } from '../theme-context.js';
import type { Recommendation } from '../../recommendations.js';

interface Props {
  recommendations: readonly Recommendation[];
  selectedIndex: number;
}

export function RecommendationCards(props: Props): React.JSX.Element | null {
  const palette = useTheme();
  if (props.recommendations.length === 0) return null;

  return (
    <Box flexDirection="column" paddingX={1}>
      <Text color={palette.textMuted}>
        Next steps — Tab to cycle · Enter to use · Esc to dismiss
      </Text>
      {props.recommendations.map((rec, i) => {
        const selected = i === props.selectedIndex;
        return (
          <Text
            key={rec.id}
            color={selected ? palette.accent : palette.textMuted}
            bold={selected}
          >
            {selected ? '▸' : ' '} {i + 1}. {rec.label}
            <Text color={palette.textMuted} dimColor>
              {'  '}
              {rec.reason}
            </Text>
          </Text>
        );
      })}
    </Box>
  );
}
