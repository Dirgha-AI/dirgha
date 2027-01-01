/**
 * Pinned sessions and quick-switch slots (parity S-14).
 *
 * A pin is a durable pointer to a session, optionally bound to a quick slot
 * 1–9. The set lives in `~/.dirgha/session-pins.json` and is read by the TUI
 * (`Alt+1..9` quick switch) and the `sessions pin|unpin|pins` CLI.
 */

import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { randomUUID } from "node:crypto";

export interface SessionPin {
  sessionId: string;
  /** 1-based quick slot, or null when the pin has no key bind. */
  slot: number | null;
  pinnedAt: string;
}

export const QUICK_SLOT_MIN = 1;
export const QUICK_SLOT_MAX = 9;

export function sessionPinsPath(): string {
  return join(homedir(), ".dirgha", "session-pins.json");
}

function parsePins(raw: unknown): SessionPin[] {
  if (typeof raw !== "object" || raw === null) return [];
  const list = (raw as { pins?: unknown }).pins;
  if (!Array.isArray(list)) return [];
  const seen = new Set<string>();
  const usedSlots = new Set<number>();
  const pins: SessionPin[] = [];
  for (const entry of list) {
    if (typeof entry !== "object" || entry === null) continue;
    const e = entry as Record<string, unknown>;
    if (typeof e.sessionId !== "string" || e.sessionId.length === 0) continue;
    if (seen.has(e.sessionId)) continue;
    let slot: number | null = null;
    if (
      typeof e.slot === "number" &&
      Number.isInteger(e.slot) &&
      e.slot >= QUICK_SLOT_MIN &&
      e.slot <= QUICK_SLOT_MAX &&
      !usedSlots.has(e.slot)
    ) {
      slot = e.slot;
      usedSlots.add(slot);
    }
    seen.add(e.sessionId);
    pins.push({
      sessionId: e.sessionId,
      slot,
      pinnedAt: typeof e.pinnedAt === "string" ? e.pinnedAt : new Date(0).toISOString(),
    });
  }
  return pins;
}

export async function loadSessionPins(path: string = sessionPinsPath()): Promise<SessionPin[]> {
  try {
    const text = await readFile(path, "utf8");
    return parsePins(JSON.parse(text));
  } catch {
    return [];
  }
}

async function writePins(pins: SessionPin[], path: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.${randomUUID().slice(0, 6)}.tmp`;
  await writeFile(tmp, `${JSON.stringify({ version: 1, pins }, null, 2)}\n`, "utf8");
  await rename(tmp, path);
}

/** Lowest free quick slot, or null when 1–9 are all taken. */
export function nextFreeSlot(pins: readonly SessionPin[]): number | null {
  const used = new Set(pins.map((p) => p.slot).filter((s): s is number => s !== null));
  for (let n = QUICK_SLOT_MIN; n <= QUICK_SLOT_MAX; n += 1) if (!used.has(n)) return n;
  return null;
}

export function resolveQuickSlot(pins: readonly SessionPin[], slot: number): string | null {
  return pins.find((p) => p.slot === slot)?.sessionId ?? null;
}

/**
 * Pin a session (idempotent). `slot: null` clears an existing slot; an
 * omitted slot assigns the next free one when the session is not pinned yet.
 * A slot already held by another session is taken over.
 */
export async function pinSession(
  sessionId: string,
  options: { slot?: number | null; now?: Date; path?: string } = {},
): Promise<SessionPin[]> {
  const path = options.path ?? sessionPinsPath();
  const pins = await loadSessionPins(path);
  const existing = pins.find((p) => p.sessionId === sessionId);
  if (options.slot !== undefined && options.slot !== null) {
    if (
      !Number.isInteger(options.slot) ||
      options.slot < QUICK_SLOT_MIN ||
      options.slot > QUICK_SLOT_MAX
    ) {
      throw new Error(`Quick slot must be an integer between ${QUICK_SLOT_MIN} and ${QUICK_SLOT_MAX}`);
    }
    for (const pin of pins) {
      if (pin.sessionId !== sessionId && pin.slot === options.slot) pin.slot = null;
    }
  }
  if (existing) {
    if (options.slot !== undefined) existing.slot = options.slot;
    else if (existing.slot === null) existing.slot = nextFreeSlot(pins);
  } else {
    const slot =
      options.slot === undefined
        ? nextFreeSlot(pins)
        : options.slot === null
          ? null
          : options.slot;
    pins.push({
      sessionId,
      slot,
      pinnedAt: (options.now ?? new Date()).toISOString(),
    });
  }
  await writePins(pins, path);
  return pins;
}

export async function unpinSession(
  sessionId: string,
  path: string = sessionPinsPath(),
): Promise<boolean> {
  const pins = await loadSessionPins(path);
  const kept = pins.filter((p) => p.sessionId !== sessionId);
  if (kept.length === pins.length) return false;
  await writePins(kept, path);
  return true;
}
