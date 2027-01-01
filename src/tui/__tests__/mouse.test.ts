import { describe, expect, it } from 'vitest';
import {
  DISABLE_MOUSE_TRACKING,
  ENABLE_MOUSE_TRACKING,
  parseSgrMouse,
} from '../mouse.js';

describe('SGR mouse parser', () => {
  it('maps press, wheel and right-click events with 1-based coordinates', () => {
    const data =
      '\x1b[<0;12;1M' +
      '\x1b[<2;4;8M' +
      '\x1b[<64;10;5M' +
      '\x1b[<65;10;5M' +
      '\x1b[<0;12;1m';
    expect(parseSgrMouse(data)).toEqual([
      { type: 'left-click', x: 12, y: 1 },
      { type: 'right-click', x: 4, y: 8 },
      { type: 'wheel-up', x: 10, y: 5 },
      { type: 'wheel-down', x: 10, y: 5 },
      { type: 'release', x: 12, y: 1 },
    ]);
  });

  it('ignores ordinary keyboard input and motion events', () => {
    expect(parseSgrMouse('hello')).toEqual([]);
    expect(parseSgrMouse('\x1b[<35;12;3M')).toEqual([]);
  });

  it('enables and disables the 1000/1006 tracking modes as a pair', () => {
    expect(ENABLE_MOUSE_TRACKING).toBe('\x1b[?1000h\x1b[?1006h');
    expect(DISABLE_MOUSE_TRACKING).toBe('\x1b[?1006l\x1b[?1000l');
  });
});
