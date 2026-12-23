/**
 * Paste collapse: the configurable threshold decides when a single-tick
 * buffer jump is treated as a paste, and hand-edited values are clamped.
 */

import { describe, expect, it } from "vitest";
import {
  DEFAULT_PASTE_THRESHOLDS,
  PASTE_CHAR_THRESHOLD,
  PASTE_CHAR_THRESHOLD_MAX,
  PASTE_LINE_THRESHOLD_MAX,
  countLines,
  detectPaste,
  resolvePasteThresholds,
} from "../paste-collapse.js";

const longPaste = "line ".repeat(12); // 60 chars, one line

describe("paste collapse threshold", () => {
  it("treats a large single-tick jump as a paste at the default threshold", () => {
    const segment = detectPaste("", longPaste);
    expect(segment).not.toBeNull();
    expect(segment?.chars).toBe(longPaste.length);
    expect(segment?.start).toBe(0);
    expect(segment?.end).toBe(longPaste.length);
  });

  it("leaves ordinary typing alone at the default threshold", () => {
    expect(detectPaste("hello", "hello world")).toBeNull();
    expect(PASTE_CHAR_THRESHOLD).toBe(DEFAULT_PASTE_THRESHOLDS.charThreshold);
  });

  it("collapses sooner when the configured character threshold is lower", () => {
    const thresholds = resolvePasteThresholds({ charThreshold: 5 });
    expect(detectPaste("", "abcd", thresholds)).toBeNull();
    expect(detectPaste("", "abcde", thresholds)).not.toBeNull();
    // The default threshold would not have called that a paste.
    expect(detectPaste("", "abcdef")).toBeNull();
  });

  it("collapses on line count when the configured line threshold is lower", () => {
    const thresholds = resolvePasteThresholds({ lineThreshold: 2 });
    const twoLines = "a\nb\nc";
    expect(detectPaste("", twoLines, thresholds)).not.toBeNull();
    expect(detectPaste("", twoLines, resolvePasteThresholds({ lineThreshold: 5 }))).toBeNull();
  });

  it("locates the inserted block between unchanged text", () => {
    const segment = detectPaste("head ", `head ${longPaste} tail`, {
      charThreshold: 10,
      lineThreshold: 99,
    });
    expect(segment).not.toBeNull();
    // The unchanged "head " is outside the block; " tail" is part of it.
    expect(segment?.start).toBe(5);
    expect(segment?.chars).toBe(longPaste.length + " tail".length);
  });

  it("does not collapse a buffer that shrank", () => {
    expect(detectPaste(longPaste, "x")).toBeNull();
  });
});

describe("paste threshold config", () => {
  it("defaults every unknown or missing value", () => {
    expect(resolvePasteThresholds()).toEqual(DEFAULT_PASTE_THRESHOLDS);
    expect(resolvePasteThresholds(null)).toEqual(DEFAULT_PASTE_THRESHOLDS);
    expect(resolvePasteThresholds({ charThreshold: "wide" })).toEqual(
      DEFAULT_PASTE_THRESHOLDS,
    );
  });

  it("keeps the untouched threshold at its default", () => {
    expect(resolvePasteThresholds({ charThreshold: 12 })).toEqual({
      charThreshold: 12,
      lineThreshold: DEFAULT_PASTE_THRESHOLDS.lineThreshold,
    });
  });

  it("clamps values that would collapse everything or nothing", () => {
    expect(resolvePasteThresholds({ charThreshold: 0 }).charThreshold).toBe(1);
    expect(resolvePasteThresholds({ charThreshold: -20 }).charThreshold).toBe(1);
    expect(resolvePasteThresholds({ charThreshold: 10 ** 9 }).charThreshold).toBe(
      PASTE_CHAR_THRESHOLD_MAX,
    );
    expect(resolvePasteThresholds({ lineThreshold: 10 ** 9 }).lineThreshold).toBe(
      PASTE_LINE_THRESHOLD_MAX,
    );
    expect(resolvePasteThresholds({ charThreshold: Number.NaN }).charThreshold).toBe(
      DEFAULT_PASTE_THRESHOLDS.charThreshold,
    );
    expect(resolvePasteThresholds({ charThreshold: 7.6 }).charThreshold).toBe(8);
  });

  it("counts lines the way the collapse view labels them", () => {
    expect(countLines("")).toBe(0);
    expect(countLines("one")).toBe(1);
    expect(countLines("one\ntwo\n")).toBe(3);
  });
});
