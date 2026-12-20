import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  SessionStore,
  parseSessionEntries,
  type SessionEntry,
} from "../session.js";
import {
  BUNDLE_MANIFEST_FILE,
  entriesSha256,
  escapeHtml,
  parseSessionImportText,
  readShareBundle,
  renderSessionHtml,
  verifySessionBundle,
  writeSessionBundle,
  writeShareBundle,
  type SessionBundleManifest,
} from "../session-export.js";

const NOW = new Date("2026-12-10T12:00:00.000Z");
const TS = "2026-12-01T00:00:00.000Z";

const HOSTILE: SessionEntry[] = [
  { type: "title", ts: TS, title: 'Hostile <script>alert("t")</script>' },
  {
    type: "message",
    ts: TS,
    message: {
      role: "user",
      content: '<img src=x onerror="alert(1)"> & "quotes" \'single\'',
    },
  },
  {
    type: "message",
    ts: TS,
    message: {
      role: "assistant",
      content: [
        { type: "text", text: "ok <b>bold</b>" },
        { type: "thinking", text: "secret <i>thought</i>" },
        {
          type: "tool_use",
          id: "tool-1",
          name: "bash",
          input: { cmd: 'echo "<script>" & ls' },
        },
        {
          type: "tool_result",
          toolUseId: "tool-1",
          content: "</pre><script>bad()</script>",
          isError: true,
        },
      ],
    },
  },
  {
    type: "usage",
    ts: TS,
    usage: { inputTokens: 10, outputTokens: 5, cachedTokens: 2, costUsd: 0.001 },
  },
  { type: "model_change", ts: TS, from: "model-a", to: "model-b" },
  { type: "compaction", ts: TS, keptFrom: TS, summary: "summary <x>" },
  { type: "branch", ts: TS, parentId: "parent-id", name: "fix <y>" },
  { type: "system", ts: TS, event: "note", data: { key: "<v>" } },
];

describe("session export matrix", () => {
  let tmpDir: string;
  let outDir: string;

  const writeSession = (id: string, entries: SessionEntry[]): void => {
    writeFileSync(
      join(tmpDir, `${id}.jsonl`),
      entries.map((entry) => `${JSON.stringify(entry)}\n`).join(""),
      "utf8",
    );
  };

  const exportSingle = async (id = "sess-1"): Promise<{
    manifest: SessionBundleManifest;
    dir: string;
  }> => {
    const written = await writeSessionBundle({
      store: new SessionStore(tmpDir),
      selection: { kind: "single", rootId: id },
      outDir,
      now: NOW,
    });
    return { manifest: written.manifest, dir: written.dir };
  };

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "session-export-"));
    outDir = mkdtempSync(join(tmpdir(), "session-export-out-"));
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
    rmSync(outDir, { recursive: true, force: true });
  });

  it("round-trips JSONL export through import with identical state", async () => {
    writeSession("sess-1", HOSTILE);
    const { manifest } = await exportSingle();
    const record = manifest.sessions[0]!;
    const raw = readFileSync(join(outDir, record.jsonl.file), "utf8");

    const parsed = parseSessionEntries(raw);
    expect(parsed).toEqual(HOSTILE);
    expect(record.jsonl.entries).toBe(HOSTILE.length);
    expect(record.entriesSha256).toBe(entriesSha256(HOSTILE));

    // The same parser the import subcommand uses.
    const { entries } = parseSessionImportText(raw);
    expect(entries).toEqual(HOSTILE);

    // Persist through the real store and replay the identical entries.
    const store = new SessionStore(tmpDir);
    const imported = await store.create("imported-round-trip");
    for (const entry of entries) await imported.append(entry);
    expect(await imported.replayAll()).toEqual(HOSTILE);
    expect(entriesSha256(await imported.replayAll())).toBe(record.entriesSha256);
  });

  it("renders self-contained HTML with escaping and folded tool calls", async () => {
    writeSession("sess-1", HOSTILE);
    const { manifest } = await exportSingle();
    const html = readFileSync(join(outDir, manifest.sessions[0]!.html.file), "utf8");

    expect(html.startsWith("<!doctype html>")).toBe(true);
    // Hostile content never becomes markup.
    expect(html).not.toContain("<script");
    expect(html).not.toContain("<img");
    expect(html).toContain("&lt;script&gt;");
    expect(html).toContain("&lt;img");
    expect(html).toContain("&amp;");
    expect(html).toContain("&quot;");
    expect(html).toContain("&#39;");
    // No external resources or executable attributes: inspect real tags
    // only, since escaped transcript text still contains "src=" as text.
    const tags = html.match(/<[^>]+>/g) ?? [];
    expect(tags.some((tag) => /\s(?:src|href|on\w+)=/i.test(tag))).toBe(false);
    // Tool calls/results and thinking are folded with native details.
    expect(html).toContain('<details class="fold tool">');
    expect(html).toContain("tool result · error");
    expect(html).toContain('<details class="fold thinking">');
    expect(html).toContain("tool call · bash");
  });

  it("escapes standalone values", () => {
    expect(escapeHtml(`<&>"'`)).toBe("&lt;&amp;&gt;&quot;&#39;");
  });

  it("verifies manifest hashes and detects tampering", async () => {
    writeSession("sess-1", HOSTILE);
    const { manifest } = await exportSingle();
    expect((await verifySessionBundle(outDir)).ok).toBe(true);

    const htmlPath = join(outDir, manifest.sessions[0]!.html.file);
    const jsonlPath = join(outDir, manifest.sessions[0]!.jsonl.file);
    const originalHtml = readFileSync(htmlPath, "utf8");
    const originalJsonl = readFileSync(jsonlPath, "utf8");

    writeFileSync(htmlPath, `${originalHtml}<!-- tampered -->`, "utf8");
    const htmlTamper = await verifySessionBundle(outDir);
    expect(htmlTamper.ok).toBe(false);
    expect(htmlTamper.errors.join("\n")).toContain("sha256 mismatch");

    writeFileSync(htmlPath, originalHtml, "utf8");
    writeFileSync(jsonlPath, originalJsonl.replace("Hostile", "H0stile"), "utf8");
    const jsonlTamper = await verifySessionBundle(outDir);
    expect(jsonlTamper.ok).toBe(false);
    expect(jsonlTamper.errors.join("\n")).toMatch(/sha256 mismatch|entries sha256 mismatch/);

    writeFileSync(jsonlPath, originalJsonl, "utf8");
    rmSync(htmlPath);
    const missing = await verifySessionBundle(outDir);
    expect(missing.ok).toBe(false);
    expect(missing.errors.join("\n")).toContain("missing file");
  });

  it("is byte-for-byte deterministic for a fixed clock", async () => {
    writeSession("sess-1", HOSTILE);
    const secondOut = mkdtempSync(join(tmpdir(), "session-export-out2-"));
    try {
      const first = await exportSingle();
      const second = await writeSessionBundle({
        store: new SessionStore(tmpDir),
        selection: { kind: "single", rootId: "sess-1" },
        outDir: secondOut,
        now: NOW,
      });
      expect(second.manifest).toEqual(first.manifest);
      for (const record of first.manifest.sessions) {
        expect(readFileSync(join(secondOut, record.jsonl.file), "utf8")).toBe(
          readFileSync(join(outDir, record.jsonl.file), "utf8"),
        );
        expect(readFileSync(join(secondOut, record.html.file), "utf8")).toBe(
          readFileSync(join(outDir, record.html.file), "utf8"),
        );
      }
    } finally {
      rmSync(secondOut, { recursive: true, force: true });
    }
  });

  it("selects single, subtree and all in tree order", async () => {
    writeSession("root-a", [
      { type: "message", ts: "2026-12-01T00:00:00.000Z", message: { role: "user", content: "a" } },
    ]);
    writeSession("child-b", [
      { type: "branch", ts: "2026-12-02T00:00:00.000Z", parentId: "root-a", name: "b" },
      { type: "message", ts: "2026-12-02T00:00:01.000Z", message: { role: "user", content: "b" } },
    ]);
    writeSession("grand-c", [
      { type: "branch", ts: "2026-12-03T00:00:00.000Z", parentId: "child-b", name: "c" },
      { type: "message", ts: "2026-12-03T00:00:01.000Z", message: { role: "user", content: "c" } },
    ]);
    writeSession("child-d", [
      { type: "branch", ts: "2026-12-02T12:00:00.000Z", parentId: "root-a", name: "d" },
      { type: "message", ts: "2026-12-02T12:00:01.000Z", message: { role: "user", content: "d" } },
    ]);
    writeSession("root-z", [
      { type: "message", ts: "2026-12-04T00:00:00.000Z", message: { role: "user", content: "z" } },
    ]);

    const idsFor = async (kind: "single" | "subtree" | "all", rootId?: string): Promise<string[]> => {
      const dir = mkdtempSync(join(tmpdir(), "session-export-sel-"));
      try {
        const written = await writeSessionBundle({
          store: new SessionStore(tmpDir),
          selection: { kind, rootId },
          outDir: dir,
          now: NOW,
        });
        return written.manifest.sessions.map((session) => session.id);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    };

    expect(await idsFor("single", "child-b")).toEqual(["child-b"]);
    expect(await idsFor("subtree", "root-a")).toEqual([
      "root-a",
      "child-b",
      "grand-c",
      "child-d",
    ]);
    expect(await idsFor("all")).toEqual([
      "root-a",
      "child-b",
      "grand-c",
      "child-d",
      "root-z",
    ]);
  });

  it("writes one verifiable share file with hashes", async () => {
    writeSession("sess-1", HOSTILE);
    const shareFile = join(outDir, "share.json");
    const written = await writeShareBundle({
      store: new SessionStore(tmpDir),
      selection: { kind: "single", rootId: "sess-1" },
      outFile: shareFile,
      now: NOW,
    });
    expect(written.manifest.sessions).toHaveLength(1);
    expect(written.files).toHaveLength(2);

    const read = await readShareBundle(shareFile);
    expect(read.ok).toBe(true);
    expect(read.errors).toEqual([]);
    expect(read.manifest).toEqual(written.manifest);
    const record = read.manifest!.sessions[0]!;
    expect(read.files![record.jsonl.file]).toContain('"type":"message"');
    expect(read.files![record.html.file]).toContain("<!doctype html>");

    // Tamper with one embedded file; hashes catch it.
    const payload = JSON.parse(readFileSync(shareFile, "utf8")) as {
      files: Record<string, string>;
    };
    payload.files[record.jsonl.file] = `${payload.files[record.jsonl.file]}\n{"type":"system","ts":"${TS}","event":"injected"}`;
    writeFileSync(shareFile, JSON.stringify(payload, null, 2), "utf8");
    const tampered = await readShareBundle(shareFile);
    expect(tampered.ok).toBe(false);
    expect(tampered.errors.join("\n")).toMatch(/sha256 mismatch|entry count mismatch|entries sha256 mismatch/);
  });

  it("renders an empty transcript without crashing", () => {
    const html = renderSessionHtml({ id: "empty", title: null, entries: [] });
    expect(html).toContain("empty");
    expect(html).toContain("0 entries · 0 messages");
  });

  it("writes an importable manifest file", async () => {
    writeSession("sess-1", HOSTILE);
    await exportSingle();
    const manifest = JSON.parse(
      readFileSync(join(outDir, BUNDLE_MANIFEST_FILE), "utf8"),
    ) as SessionBundleManifest;
    expect(manifest.format).toBe("dirgha-session-bundle");
    expect(manifest.version).toBe(1);
    expect(manifest.fidelity.roundTrip).toContain("import-session");
    expect(manifest.selection).toEqual({ kind: "single", rootId: "sess-1" });
  });
});
