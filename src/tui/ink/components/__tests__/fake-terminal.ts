/**
 * Minimal fake terminal for component-level Ink tests.
 *
 * Ink's own renderer reads keystrokes from `stdin` on the `"readable"` event
 * (see ink/build/components/App.js) and writes frames to `stdout`. This harness
 * provides both sides so a component can be driven with the same byte
 * sequences a real terminal sends — Esc (`\x1b`), carriage-return Enter,
 * printable runs — without a TTY.
 *
 * `ink-testing-library` is not a dependency of this repo, so this stays a small
 * local fixture: no new package, no network, deterministic frames.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { EventEmitter } from "node:events";
import { Writable } from "node:stream";

const ANSI = /\x1b\[[0-9;?]*[A-Za-z]|\x1b\][^\x07]*\x07|\x1b[=>]/g;

/** Remove SGR/cursor escapes so assertions read the text a user sees. */
export function stripAnsi(input: string): string {
  return input.replace(ANSI, "").replace(/\r/g, "");
}

/** Captured stdout: one entry per Ink write. */
export class CaptureStream extends Writable {
  readonly frames: string[] = [];
  columns = 120;
  rows = 40;
  isTTY = true;

  _write(chunk: Buffer, _enc: string, cb: () => void): void {
    this.frames.push(chunk.toString("utf8"));
    cb();
  }

  // Ink calls these when it can; no-ops keep frame capture linear.
  cursorTo(): void {}
  clearLine(): void {}
  moveCursor(): void {}
}

/**
 * Captured stdin. `write()` pushes one byte sequence and signals `readable`,
 * exactly what a terminal does for a paste or a run of typed keys.
 *
 * `setEncoding` is intentionally a no-op: Ink's parser accepts Buffers
 * (`pending + chunk` stringifies), and leaving it off keeps `read()` honest.
 */
export class FakeStdin extends EventEmitter {
  isTTY = true;
  private readonly chunks: Buffer[] = [];

  setEncoding(): void {}
  read(): Buffer | null {
    return this.chunks.shift() ?? null;
  }
  resume(): void {}
  pause(): void {}
  setRawMode(): this {
    return this;
  }
  ref(): void {}
  unref(): void {}

  write(sequence: string): void {
    this.chunks.push(Buffer.from(sequence, "utf8"));
    this.emit("readable");
  }
}

/** Wait long enough for Ink to parse, re-render and flush a frame. */
export function settle(ms = 30): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
