import { describe, it, expect } from "vitest";
import {
  BRACKETED_PASTE_END,
  BRACKETED_PASTE_START,
  BracketedPasteExtractor,
  PasteBurstDetector,
  PastePlaceholderStore,
  createPastePlaceholder,
  expandPlaceholders,
  formatByteSize,
  parseBracketedPasteStream,
  shouldCollapsePaste,
  stripBracketedPasteMarkers,
} from "../ink/input/paste.js";

describe("BracketedPasteExtractor", () => {
  it("extracts a simple bracketed paste and surrounding text", () => {
    const res = parseBracketedPasteStream(
      `before ${BRACKETED_PASTE_START}hello\nworld${BRACKETED_PASTE_END} after`,
    );
    expect(res.pastes).toEqual(["hello\nworld"]);
    expect(res.text).toBe("before  after");
  });

  it("handles start escape split at every byte boundary", () => {
    const payload = "x".repeat(1024);
    for (let cut = 1; cut < BRACKETED_PASTE_START.length; cut += 1) {
      const res = parseBracketedPasteStream([
        BRACKETED_PASTE_START.slice(0, cut),
        BRACKETED_PASTE_START.slice(cut) + payload + BRACKETED_PASTE_END,
      ]);
      expect(res.pastes).toEqual([payload]);
      expect(res.text).toBe("");
    }
  });

  it("handles end escape split at every byte boundary", () => {
    const payload = "y".repeat(1024);
    for (let cut = 1; cut < BRACKETED_PASTE_END.length; cut += 1) {
      const res = parseBracketedPasteStream([
        BRACKETED_PASTE_START + payload + BRACKETED_PASTE_END.slice(0, cut),
        BRACKETED_PASTE_END.slice(cut) + "tail",
      ]);
      expect(res.pastes).toEqual([payload]);
      expect(res.text).toBe("tail");
    }
  });

  it("handles a full stream delivered one character at a time", () => {
    const payload = "line1\nline2\nline3";
    const stream = `pre ${BRACKETED_PASTE_START}${payload}${BRACKETED_PASTE_END} post`;
    const res = parseBracketedPasteStream(stream.split(""));
    expect(res.pastes).toEqual([payload]);
    expect(res.text).toBe("pre  post");
  });

  it("handles multiple pastes in one stream", () => {
    const res = parseBracketedPasteStream(
      `a${BRACKETED_PASTE_START}one${BRACKETED_PASTE_END}b${BRACKETED_PASTE_START}two${BRACKETED_PASTE_END}c`,
    );
    expect(res.pastes).toEqual(["one", "two"]);
    expect(res.text).toBe("abc");
  });

  it("handles 100 KB paste split across chunks", () => {
    const big = "z".repeat(100 * 1024);
    const stream = BRACKETED_PASTE_START + big + BRACKETED_PASTE_END;
    const chunks: string[] = [];
    for (let i = 0; i < stream.length; i += 1024) {
      chunks.push(stream.slice(i, i + 1024));
    }
    const res = parseBracketedPasteStream(chunks);
    expect(res.pastes).toHaveLength(1);
    expect(res.pastes[0]).toBe(big);
    expect(res.text).toBe("");
  });

  it("flushes an unclosed paste as best-effort paste content", () => {
    const extractor = new BracketedPasteExtractor();
    const events = extractor.feed(BRACKETED_PASTE_START + "partial");
    expect(events).toEqual([]);
    expect(extractor.inPaste).toBe(true);
    expect(extractor.flush()).toEqual([{ type: "paste", text: "partial" }]);
    expect(extractor.inPaste).toBe(false);
  });

  it("strips literal markers from already-read text", () => {
    expect(
      stripBracketedPasteMarkers(
        `${BRACKETED_PASTE_START}abc${BRACKETED_PASTE_END}`,
      ),
    ).toBe("abc");
  });
});

describe("PasteBurstDetector", () => {
  it("ignores ordinary typing", () => {
    const det = new PasteBurstDetector();
    expect(det.observe("hel", "hell", 1)).toBeNull();
    expect(det.observe("hell", "hello", 2)).toBeNull();
  });

  it("1 KB paste is detected but not collapsed by default 8 KB threshold", () => {
    const det = new PasteBurstDetector();
    const text = "a".repeat(1024);
    const burst = det.observe("", text, 1000);
    expect(burst).not.toBeNull();
    expect(burst!.chars).toBe(1024);
    expect(burst!.bytes).toBe(1024);
    expect(burst!.collapsed).toBe(false);
  });

  it("100 KB paste collapses behind a compact placeholder", () => {
    const det = new PasteBurstDetector();
    const text = "b".repeat(100 * 1024);
    const burst = det.observe("", text, 1000);
    expect(burst).not.toBeNull();
    expect(burst!.bytes).toBe(102400);
    expect(burst!.collapsed).toBe(true);
    expect(burst!.lines).toBe(1);
  });

  it("merges multi-tick chunks within the burst window", () => {
    const det = new PasteBurstDetector();
    let value = "x".repeat(100);
    const first = det.observe("", value, 1000);
    expect(first!.chunks).toBe(1);
    for (let i = 0; i < 10; i += 1) {
      const next = value + "y".repeat(10);
      const merged = det.observe(value, next, 1000 + i * 5);
      expect(merged).not.toBeNull();
      value = next;
      if (i === 9) {
        expect(merged!.chunks).toBe(11);
        expect(merged!.chars).toBe(200);
        expect(merged!.start).toBe(0);
        expect(merged!.end).toBe(200);
      }
    }
  });

  it("merges a 100 KB paste arriving in 1 KB chunks", () => {
    const det = new PasteBurstDetector();
    let value = "";
    let burst = null as ReturnType<PasteBurstDetector["observe"]>;
    for (let i = 0; i < 100; i += 1) {
      const next = value + "c".repeat(1024);
      burst = det.observe(value, next, 1000 + i * 10);
      value = next;
    }
    expect(burst).not.toBeNull();
    expect(burst!.bytes).toBe(102400);
    expect(burst!.chunks).toBe(100);
    expect(burst!.collapsed).toBe(true);
  });

  it("does not merge chunks separated by more than the burst window", () => {
    const det = new PasteBurstDetector({ burstWindowMs: 50 });
    const first = det.observe("", "x".repeat(100), 1000);
    expect(first!.chunks).toBe(1);
    const second = det.observe("x".repeat(100), "x".repeat(200), 5000);
    expect(second).not.toBeNull();
    expect(second!.chunks).toBe(1);
    expect(second!.start).toBe(100);
  });

  it("detects multi-line pastes via line threshold", () => {
    const det = new PasteBurstDetector();
    const burst = det.observe("a", "a\n1\n2\n3", 1000);
    expect(burst).not.toBeNull();
    expect(burst!.lines).toBe(4);
  });
});

describe("paste placeholders", () => {
  it("collapses only pastes strictly larger than the threshold", () => {
    expect(shouldCollapsePaste("a".repeat(8192), 8192)).toBe(false);
    expect(shouldCollapsePaste("a".repeat(8193), 8192)).toBe(true);
  });

  it("creates a compact token with byte size and line count", () => {
    const text = "first line\n" + "z".repeat(100 * 1024);
    const placeholder = createPastePlaceholder(text, 1);
    expect(placeholder.token).toContain("#1");
    expect(placeholder.token).toContain("KB");
    expect(placeholder.token).toContain("2 lines");
    expect(placeholder.preview).toBe("first line");
    expect(placeholder.token.length).toBeLessThan(60);
  });

  it("formats byte sizes", () => {
    expect(formatByteSize(512)).toBe("512 B");
    expect(formatByteSize(2048)).toBe("2.0 KB");
    expect(formatByteSize(2 * 1024 * 1024)).toBe("2.0 MB");
  });

  it("stores and expands placeholders", () => {
    const store = new PastePlaceholderStore();
    const big = "q".repeat(100 * 1024);
    const p = store.add(big);
    expect(store.size).toBe(1);
    expect(store.get(p.id)?.token).toBe(p.token);
    expect(store.expand(p.id)).toBe(big);
    expect(expandPlaceholders(`before ${p.token} after`, store)).toBe(
      `before ${big} after`,
    );
    expect(store.remove(p.id)).toBe(true);
    expect(store.expand(p.id)).toBeUndefined();
    expect(store.size).toBe(0);
  });
});
