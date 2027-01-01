/**
 * SGR (1006) mouse support for the Ink TUI.
 *
 * Terminals report mouse press, release and wheel events as
 * `ESC [ < button ; column ; row M|m`. The parser ignores motion and
 * unknown buttons so a terminal that only understands the basic protocol
 * stays inert.
 */

export type MouseEventType =
  | 'left-click'
  | 'right-click'
  | 'wheel-up'
  | 'wheel-down'
  | 'release';

export interface MouseEvent {
  type: MouseEventType;
  /** 1-based terminal column. */
  x: number;
  /** 1-based terminal row. */
  y: number;
}

export const ENABLE_MOUSE_TRACKING = '\x1b[?1000h\x1b[?1006h';
export const DISABLE_MOUSE_TRACKING = '\x1b[?1006l\x1b[?1000l';

const SGR_MOUSE = /\x1b\[<(\d+);(\d+);(\d+)([Mm])/g;

export function parseSgrMouse(data: string): MouseEvent[] {
  const events: MouseEvent[] = [];
  for (const match of data.matchAll(SGR_MOUSE)) {
    const button = Number(match[1]);
    const x = Number(match[2]);
    const y = Number(match[3]);
    const action = match[4];
    if (button === 64) events.push({ type: 'wheel-up', x, y });
    else if (button === 65) events.push({ type: 'wheel-down', x, y });
    else if (action === 'm') events.push({ type: 'release', x, y });
    else if (button === 0) events.push({ type: 'left-click', x, y });
    else if (button === 2) events.push({ type: 'right-click', x, y });
  }
  return events;
}
