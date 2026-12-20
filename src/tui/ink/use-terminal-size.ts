/**
 * Live terminal dimensions for resize-safe TUI components.
 *
 * Reads `stdout.columns/rows` synchronously during render so the very
 * first frame after a resize event is already laid out at the new size
 * (no stale-width intermediate frame). A resize subscription forces a
 * re-render when Ink's own resize render has not already updated the
 * component, and ignores no-op size changes.
 */

import * as React from 'react';
import { useStdout } from 'ink';

export interface TerminalSize {
  columns: number;
  rows: number;
}

export function useTerminalSize(): TerminalSize {
  const { stdout } = useStdout();
  const [, forceRender] = React.useReducer((n: number) => n + 1, 0);
  const lastKeyRef = React.useRef<string>('');

  React.useEffect(() => {
    const stream = stdout as
      | (NodeJS.WriteStream & {
          on?: (event: string, listener: () => void) => unknown;
          off?: (event: string, listener: () => void) => unknown;
        })
      | undefined;
    if (!stream || typeof stream.on !== 'function') return;
    const keyOf = (): string => `${stream.columns ?? 80}x${stream.rows ?? 24}`;
    lastKeyRef.current = keyOf();
    const onResize = (): void => {
      const next = keyOf();
      if (next === lastKeyRef.current) return;
      lastKeyRef.current = next;
      forceRender();
    };
    stream.on('resize', onResize);
    return () => {
      stream.off?.('resize', onResize);
    };
  }, [stdout]);

  return {
    columns: stdout?.columns ?? 80,
    rows: stdout?.rows ?? 24,
  };
}
