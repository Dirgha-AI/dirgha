import { describe, test, expect, afterEach } from "vitest";
import { Writable } from "node:stream";
import { EventEmitter } from "node:events";
import * as React from "react";
import { render } from "ink";
import { IncrementalParser, parse } from "../tui/ink/markdown/parser.js";
import {
  MarkdownDisplay,
  __markdownRenderProbe,
} from "../tui/ink/markdown/display.js";
import { paletteFor } from "../tui/theme.js";

class CaptureStream extends Writable {
  frames: string[] = [];
  columns = 100;
  rows = 40;
  isTTY = true;
  _write(chunk: Buffer, _enc: string, cb: () => void): void {
    this.frames.push(chunk.toString("utf8"));
    cb();
  }
  cursorTo() {}
  clearLine() {}
  moveCursor() {}
}

class FakeStdin extends EventEmitter {
  isTTY = true;
  setEncoding() {}
  read(): null {
    return null;
  }
  resume() {}
  pause() {}
  setRawMode() {
    return this;
  }
  ref() {}
  unref() {}
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

describe("IncrementalParser", () => {
  test("append chunks match a full parse at every step", () => {
    const doc = [
      "# Heading\n\n",
      "First paragraph with **bold** text.\n\n",
      "- item one\n- item two\n\n",
      "```ts\nconst a = 1;\nconst b = 2;\n```\n\n",
      "| col | col2 |\n| --- | --- |\n| a | b |\n\n",
      "> quoted line\n> second line\n\n",
      "Tail paragraph that streams in pieces",
    ];
    const parser = new IncrementalParser();
    let text = "";
    for (const chunk of doc) {
      // Split each chunk into small pieces to simulate streaming deltas.
      for (let i = 0; i < chunk.length; i += 7) {
        text += chunk.slice(i, i + 7);
        const incremental = parser.parse(text);
        expect(incremental).toEqual(parse(text));
      }
    }
    const stats = parser.getStats();
    expect(stats.fullParses).toBe(1);
    expect(stats.incrementalParses).toBeGreaterThan(0);
    expect(stats.lastWasFull).toBe(false);
  });

  test("re-parses only the trailing block and preserves stable block identity", () => {
    const parser = new IncrementalParser();
    const base =
      "Intro paragraph.\n\n## Section\n\n" +
      "A long stable paragraph. ".repeat(40) +
      "\n\n";
    const first = parser.parse(base + "tail one");
    const firstTail = first[first.length - 1];

    const second = parser.parse(base + "tail one and more");
    // Stable prefix blocks are reused by reference.
    for (let i = 0; i < first.length - 1; i++) {
      expect(second[i]).toBe(first[i]);
    }
    // The trailing block was re-parsed (content changed).
    expect(second[second.length - 1]).not.toBe(firstTail);
    expect(second[second.length - 1]).toEqual({
      kind: "paragraph",
      text: "tail one and more",
    });

    const stats = parser.getStats();
    expect(stats.incrementalParses).toBe(1);
    // Only the trailing block's text was re-parsed, not the whole document.
    expect(stats.lastReparsedChars).toBe("tail one and more".length);
    expect(stats.lastReparsedChars).toBeLessThan(base.length);
  });

  test("handles edits that are not appends by falling back to a full parse", () => {
    const parser = new IncrementalParser();
    parser.parse("# One\n\ntext");
    const blocks = parser.parse("# Two\n\ntext");
    expect(blocks).toEqual(parse("# Two\n\ntext"));
    expect(parser.getStats().fullParses).toBe(2);
    expect(parser.getStats().lastWasFull).toBe(true);
  });

  test("unclosed code fence absorbs appended lines instead of spawning paragraphs", () => {
    const parser = new IncrementalParser();
    parser.parse("```ts\nconst a = 1;");
    const blocks = parser.parse("```ts\nconst a = 1;\nconst b = 2;");
    expect(blocks).toEqual([
      { kind: "code", lang: "ts", lines: ["const a = 1;", "const b = 2;"] },
    ]);
  });
});

describe("MarkdownDisplay incremental render", () => {
  const mounted: Array<{ unmount: () => void }> = [];

  afterEach(() => {
    __markdownRenderProbe.onBlock = undefined;
    for (const m of mounted.splice(0)) m.unmount();
  });

  test("appending a chunk does not re-render stable leading blocks", async () => {
    const palette = paletteFor("dark");
    const initial =
      "# Title\n\nFirst paragraph.\n\nSecond paragraph.\n\nThird paragraph.";
    const stdout = new CaptureStream();
    const stdin = new FakeStdin();
    const seen: string[] = [];
    __markdownRenderProbe.onBlock = (kind, idx) => seen.push(`${kind}:${idx}`);

    const instance = render(
      React.createElement(MarkdownDisplay, {
        text: initial,
        palette,
        width: 80,
      }),
      {
        stdout: stdout as unknown as NodeJS.WriteStream,
        stderr: stdout as unknown as NodeJS.WriteStream,
        stdin: stdin as unknown as NodeJS.ReadStream,
        debug: true,
        exitOnCtrlC: false,
        patchConsole: false,
      },
    );
    mounted.push(instance);
    await sleep(30);
    const initialRenders = [...seen];
    expect(initialRenders.length).toBeGreaterThan(0);
    seen.length = 0;

    instance.rerender(
      React.createElement(MarkdownDisplay, {
        text: initial + " Extended tail.",
        palette,
        width: 80,
      }),
    );
    await sleep(30);

    // Blocks are heading, blank, paragraph, blank, paragraph, blank,
    // trailing paragraph (index 6). Only the trailing block changed; the
    // leading blocks kept their object identity and were skipped by
    // React.memo.
    for (let i = 0; i < 6; i++) {
      expect(seen.some((entry) => entry.endsWith(`:${i}`))).toBe(false);
    }
    expect(seen).toContain("paragraph:6");
  });
});
